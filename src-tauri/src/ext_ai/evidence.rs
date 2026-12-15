use crate::git::git_command;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::{Child, ChildStdout},
};

const LIMIT: usize = 64 * 1024;
const LIST_LIMIT: usize = 24 * 1024;
const SAMPLES: usize = 12;
const ERROR: &str = "ステージ済みの差分を取得できません。";

#[derive(Debug, PartialEq)]
pub(crate) struct Evidence {
    pub text: String,
    pub summary: Option<Summary>,
    pub fingerprint: [u8; 32],
}

#[derive(Debug, PartialEq, serde::Serialize)]
pub(crate) struct Summary {
    pub grouped: bool,
    pub files: usize,
    pub paths: Vec<String>,
}

impl Summary {
    pub fn notice(&self) -> String {
        let mode = if self.grouped {
            "ディレクトリ集計"
        } else {
            "ファイル一覧"
        };
        format!(
            "要約生成（{mode}・全{}件中{}件の差分を抜粋）",
            self.files,
            self.paths.len()
        )
    }
}

impl Evidence {
    pub fn preview_id(&self) -> [u8; 32] {
        Sha256::new()
            .chain_update(self.fingerprint)
            .chain_update(self.text.as_bytes())
            .finalize()
            .into()
    }
}

fn diff(repo: &str, flags: &[&str], path: Option<&str>) -> Result<(Child, ChildStdout), String> {
    let mut cmd = git_command(
        repo,
        &[
            "diff",
            "--cached",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--submodule=short",
        ],
        true,
        false,
    );
    cmd.args(flags).arg("--");
    if let Some(path) = path {
        cmd.arg(format!(":(top,literal){path}"));
    }
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let stdout = child.stdout.take().unwrap();
    Ok((child, stdout))
}

async fn check(mut child: Child) -> Result<(), String> {
    if child.wait().await.map_err(|_| ERROR)?.success() {
        Ok(())
    } else {
        Err(ERROR.into())
    }
}

// Include both blob IDs, modes and paths even when the prompt omits their contents.
pub(crate) async fn fingerprint(repo: &str) -> Result<[u8; 32], String> {
    let (child, mut out) = diff(repo, &["--raw", "--no-abbrev", "--no-renames", "-z"], None)?;
    let mut hash = Sha256::new();
    let mut buf = [0; 8192];
    let mut header = true;
    let mut empty = true;
    let mut at_start = true;
    loop {
        let n = out.read(&mut buf).await.map_err(|_| ERROR)?;
        if n == 0 {
            break;
        }
        empty = false;
        hash.update(&buf[..n]);
        for &byte in &buf[..n] {
            if byte == 0 {
                header = !header;
                at_start = true;
            } else if header && byte == b'U' {
                return Err("競合を解消してください。".into());
            } else {
                at_start = false;
            }
        }
    }
    check(child).await?;
    if empty || !header || !at_start {
        return Err("競合を解消し、変更をステージしてください。".into());
    }
    Ok(hash.finalize().into())
}

async fn patch(repo: &str, path: Option<&str>, limit: usize) -> Result<(String, bool), String> {
    let flags: &[&str] = if path.is_some() {
        &["--no-renames", "-U0"]
    } else {
        &[]
    };
    let (child, out) = diff(repo, flags, path)?;
    let mut bytes = Vec::new();
    out.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| ERROR)?;
    let overflow = bytes.len() > limit;
    if !overflow {
        check(child).await?;
    } // Otherwise kill_on_drop stops Git without buffering the rest.
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    let truncated = overflow || text.len() > limit;
    if truncated {
        text.truncate(text.floor_char_boundary(limit));
    }
    Ok((text, truncated))
}

fn priority(path: &str) -> u8 {
    let lower = path.to_ascii_lowercase();
    let name = lower.rsplit('/').next().unwrap();
    if lower.split('/').any(|s| {
        matches!(
            s,
            "dist" | "build" | "vendor" | "node_modules" | "generated" | "target"
        )
    }) || matches!(
        name,
        "package-lock.json" | "pnpm-lock.yaml" | "npm-shrinkwrap.json"
    ) || name.ends_with(".lock")
        || name.contains(".min.")
        || name.contains(".generated.")
        || name.ends_with(".map")
    {
        2
    } else if matches!(
        name.rsplit('.').next().unwrap(),
        "md" | "txt" | "rst" | "svg" | "csv"
    ) {
        1
    } else {
        0
    }
}

#[derive(Default)]
struct Group {
    files: usize,
    added: usize,
    removed: usize,
    candidates: Vec<(u8, std::cmp::Reverse<usize>, String)>,
}

#[derive(Default)]
struct Stats {
    list: String,
    grouped: bool,
    files: usize,
    dirs: BTreeMap<String, Group>,
}

impl Stats {
    fn record(&mut self, row: &[u8]) -> Result<(), String> {
        let row = String::from_utf8_lossy(row);
        let mut fields = row.splitn(3, '\t');
        let plus = fields.next().ok_or(ERROR)?;
        let minus = fields.next().ok_or(ERROR)?;
        let path = fields.next().ok_or(ERROR)?;
        let dir = path.split_once('/').map_or(".", |(dir, _)| dir);
        let group = self.dirs.entry(dir.to_owned()).or_default();
        group.files += 1;
        self.files += 1;
        if !self.grouped {
            let line = format!("{plus}\t{minus}\t{path:?}\n");
            if self.list.len() + line.len() <= LIST_LIMIT {
                self.list.push_str(&line);
            } else {
                self.grouped = true;
                self.list.clear();
            }
        }
        if plus == "-" {
            return Ok(());
        }
        let added: usize = plus.parse().map_err(|_| ERROR)?;
        let removed: usize = minus.parse().map_err(|_| ERROR)?;
        group.added += added;
        group.removed += removed;
        if added + removed > 0 && !path.contains('\u{fffd}') && path.len() < 4096 {
            group.candidates.push((
                priority(path),
                std::cmp::Reverse(added + removed),
                path.to_owned(),
            ));
            group.candidates.sort_unstable();
            group.candidates.truncate(SAMPLES);
        }
        Ok(())
    }

    async fn summarize(mut self, repo: &str) -> Result<(String, Summary), String> {
        if self.files == 0 {
            return Err(ERROR.into());
        }
        let mut text = format!("Partial staged diff, {} files (renames counted as delete + add). Do not infer omitted details.\n", self.files);
        if self.grouped {
            text.push_str("Files, added, removed, top-level directory:\n");
            let mut dirs: Vec<_> = self.dirs.iter().collect();
            dirs.sort_by_key(|(_, g)| std::cmp::Reverse(g.files));
            for (i, (dir, g)) in dirs.iter().enumerate() {
                let line = format!("{}\t{}\t{}\t{dir:?}\n", g.files, g.added, g.removed);
                if text.len() + line.len() > LIST_LIMIT {
                    text.push_str(&format!("{} more directories omitted\n", dirs.len() - i));
                    break;
                }
                text.push_str(&line);
            }
        } else {
            text.push_str("Added, removed, path (- means binary):\n");
            text.push_str(&self.list);
        }
        // Within each priority tier, take one per directory before taking a second.
        let mut ranked = Vec::new();
        for group in self.dirs.values_mut() {
            let mut rounds = [0; 3];
            for (tier, size, path) in group.candidates.drain(..) {
                let round = &mut rounds[tier as usize];
                ranked.push((tier, *round, size, path));
                *round += 1;
            }
        }
        ranked.sort_unstable();
        ranked.truncate(SAMPLES);
        text.push_str("Selected patches (may be truncated):\n");
        let count = ranked.len();
        for (i, (_, _, _, path)) in ranked.iter().enumerate() {
            let budget = (LIMIT - text.len()) / (count - i);
            let (excerpt, cut) = patch(repo, Some(path), budget - 16).await?;
            text.push_str(&excerpt);
            if cut {
                text.push_str("\n[truncated]\n");
            }
        }
        Ok((
            text,
            Summary {
                grouped: self.grouped,
                files: self.files,
                paths: ranked.into_iter().map(|(_, _, _, path)| path).collect(),
            },
        ))
    }
}

pub(crate) async fn collect(repo: &str) -> Result<Evidence, String> {
    let fingerprint = fingerprint(repo).await?;
    let (text, overflow) = patch(repo, None, LIMIT).await?;
    if !overflow {
        if text.is_empty() {
            return Err(ERROR.into());
        }
        return Ok(Evidence {
            text,
            summary: None,
            fingerprint,
        });
    }
    let (child, out) = diff(repo, &["--numstat", "--no-renames", "-z"], None)?;
    let mut rows = BufReader::new(out).split(0);
    let mut stats = Stats::default();
    while let Some(row) = rows.next_segment().await.map_err(|_| ERROR)? {
        stats.record(&row)?;
    }
    check(child).await?;
    let (text, summary) = stats.summarize(repo).await?;
    Ok(Evidence {
        text,
        summary: Some(summary),
        fingerprint,
    })
}
