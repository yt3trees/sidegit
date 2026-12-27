// Feature module: file history and blame
use crate::git::{build_image_diff, image_mime, parse_unified_diff, repo_rel_path, run_git, valid_rev, DiffResult};
use serde::Serialize;
use std::collections::HashMap;

const BLAME_MAX_BYTES: u64 = 2 * 1024 * 1024;
const BLAME_MAX_LINES: usize = 10_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryEntry {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    pub timestamp: i64,
    /// このコミット時点でのファイルパス (リネーム追跡)
    pub path: String,
    /// リネームされたコミットのみ: 変更前のパス
    pub old_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryPage {
    pub entries: Vec<FileHistoryEntry>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub hash: String,
    pub final_line: u32,
    pub text: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameCommit {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub timestamp: i64,
    pub summary: String,
    /// このコミット時点でのパス
    pub path: String,
    pub previous_hash: Option<String>,
    pub previous_path: Option<String>,
    pub uncommitted: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameResult {
    pub lines: Vec<BlameLine>,
    pub commits: HashMap<String, BlameCommit>,
    pub truncated: bool,
    pub binary: bool,
    pub too_large: bool,
}

fn is_zero_hash(h: &str) -> bool {
    !h.is_empty() && h.chars().all(|c| c == '0')
}

/// `git log --follow` によるファイル履歴 (skip/limit でページング)
#[tauri::command]
pub async fn get_file_history(
    repo_path: String,
    file_path: String,
    skip: u32,
    limit: u32,
) -> Result<FileHistoryPage, String> {
    let limit = limit.clamp(1, 500);
    // --skip で改名コミットを飛ばすと --follow が旧名を追跡できない。
    // 先頭から次ページの先頭まで取得し、旧名を引き継いでからページを切り出す。
    let max_arg = format!("--max-count={}", u64::from(skip) + u64::from(limit) + 1);
    let raw = run_git(
        &repo_path,
        &[
            "log",
            "--follow",
            "-M",
            "--name-status",
            "--format=%x01%H%x1f%h%x1f%an%x1f%at%x1f%s",
            &max_arg,
            "--",
            &file_path,
        ],
    )
    .await?;

    let mut entries: Vec<FileHistoryEntry> = Vec::new();
    for rec in raw.split('\u{1}').skip(1) {
        let mut lines = rec.lines();
        let head = lines.next().unwrap_or("");
        let f: Vec<&str> = head.split('\u{1f}').collect();
        if f.len() < 5 {
            continue;
        }
        let mut path: Option<String> = None;
        let mut old_path: Option<String> = None;
        for l in lines {
            let cols: Vec<&str> = l.split('\t').collect();
            if cols.len() >= 3 && cols[0].starts_with('R') {
                old_path = Some(cols[1].to_string());
                path = Some(cols[2].to_string());
            } else if cols.len() >= 2 {
                path = Some(cols[cols.len() - 1].to_string());
            }
        }
        entries.push(FileHistoryEntry {
            hash: f[0].to_string(),
            short_hash: f[1].to_string(),
            author: f[2].to_string(),
            timestamp: f[3].parse().unwrap_or(0),
            subject: f[4].to_string(),
            // マージコミットなどで name-status が無い場合は直前 (新しい側) のパスを引き継ぐ
            path: path.unwrap_or_else(|| {
                entries
                    .last()
                    .and_then(|e| e.old_path.clone().or_else(|| Some(e.path.clone())))
                    .unwrap_or_else(|| file_path.clone())
            }),
            old_path,
        });
    }
    entries.drain(..entries.len().min(skip as usize));
    let has_more = entries.len() > limit as usize;
    entries.truncate(limit as usize);
    Ok(FileHistoryPage { entries, has_more })
}

/// コミット内の 1 ファイルの差分 (リネーム時は変更前パスも指定して追跡する)
#[tauri::command]
pub async fn get_file_commit_diff(
    repo_path: String,
    hash: String,
    file_path: String,
    old_path: Option<String>,
    ignore_whitespace: Option<bool>,
) -> Result<DiffResult, String> {
    let hash = valid_rev(&hash)?;
    let mut args: Vec<&str> = vec!["show", "-m", "--first-parent", "-M"];
    if ignore_whitespace.unwrap_or(false) {
        args.push("-w");
    }
    args.extend(["--format=", hash, "--", &file_path]);
    if let Some(op) = old_path.as_deref() {
        args.push(op);
    }
    let raw = run_git(&repo_path, &args).await?;
    let short: String = hash.chars().take(7).collect();
    let mut res = parse_unified_diff(format!("{short} · {file_path}"), &raw);
    if res.is_binary && image_mime(&file_path).is_some() {
        let before = format!("{hash}^:{}", old_path.as_deref().unwrap_or(&file_path));
        let after = format!("{hash}:{file_path}");
        res.image_diff = build_image_diff(&repo_path, &file_path, Some(&before), Some(&after), false).await;
    }
    Ok(res)
}

/// `git blame --porcelain` (rev 未指定なら作業ツリー)
#[tauri::command]
pub async fn get_file_blame(
    repo_path: String,
    file_path: String,
    rev: Option<String>,
) -> Result<BlameResult, String> {
    let empty = |binary: bool, too_large: bool| BlameResult {
        lines: vec![],
        commits: HashMap::new(),
        truncated: false,
        binary,
        too_large,
    };

    let full = repo_rel_path(&repo_path, &file_path)?;
    let rev_clean = match rev.as_deref() {
        Some(r) => Some(valid_rev(r)?),
        None => None,
    };
    if rev_clean.is_none() {
        if let Ok(meta) = std::fs::metadata(&full) {
            if meta.len() > BLAME_MAX_BYTES {
                return Ok(empty(false, true));
            }
        }
    }

    let mut args: Vec<&str> = vec!["blame", "--porcelain"];
    if let Some(r) = rev_clean {
        args.push(r);
    }
    args.push("--");
    args.push(&file_path);
    let raw = run_git(&repo_path, &args).await?;

    let mut lines: Vec<BlameLine> = Vec::new();
    let mut commits: HashMap<String, BlameCommit> = HashMap::new();
    let mut cur_hash = String::new();
    let mut cur_final = 0u32;
    let mut truncated = false;

    for l in raw.split('\n') {
        if let Some(text) = l.strip_prefix('\t') {
            if lines.len() >= BLAME_MAX_LINES {
                truncated = true;
                break;
            }
            let text = text.trim_end_matches('\r');
            if text.contains('\0') {
                return Ok(empty(true, false));
            }
            lines.push(BlameLine {
                hash: cur_hash.clone(),
                final_line: cur_final,
                text: text.to_string(),
            });
            continue;
        }
        let first = l.split(' ').next().unwrap_or("");
        let is_header = first.len() == 40 && first.chars().all(|c| c.is_ascii_hexdigit());
        if is_header {
            let parts: Vec<&str> = l.split(' ').collect();
            cur_hash = first.to_string();
            cur_final = parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
            commits.entry(cur_hash.clone()).or_insert_with(|| BlameCommit {
                hash: cur_hash.clone(),
                short_hash: cur_hash[..7].to_string(),
                uncommitted: is_zero_hash(&cur_hash),
                ..Default::default()
            });
            continue;
        }
        if let Some(c) = commits.get_mut(&cur_hash) {
            if let Some(v) = l.strip_prefix("author ") {
                c.author = v.to_string();
            } else if let Some(v) = l.strip_prefix("author-time ") {
                c.timestamp = v.parse().unwrap_or(0);
            } else if let Some(v) = l.strip_prefix("summary ") {
                c.summary = v.to_string();
            } else if let Some(v) = l.strip_prefix("filename ") {
                c.path = v.to_string();
            } else if let Some(v) = l.strip_prefix("previous ") {
                if let Some((h, p)) = v.split_once(' ') {
                    c.previous_hash = Some(h.to_string());
                    c.previous_path = Some(p.to_string());
                }
            }
        }
    }

    Ok(BlameResult { lines, commits, truncated, binary: false, too_large: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_option_injection_in_blame_and_commit_diff() {
        tauri::async_runtime::block_on(async {
            assert!(
                get_file_blame(".".into(), "a.txt".into(), Some("--contents=/etc/passwd".into()))
                    .await
                    .is_err()
            );
            assert!(
                get_file_blame(".".into(), "../outside.txt".into(), None)
                    .await
                    .is_err()
            );
            assert!(
                get_file_commit_diff(".".into(), "--output=evil".into(), "a.txt".into(), None, None)
                    .await
                    .is_err()
            );
        });
    }
}
