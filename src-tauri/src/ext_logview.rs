// Feature module: logview - ログ画面 (ブランチを選んで履歴を見る・2 つのブランチを比べる・マージする)
use crate::ext_branches::parse_track;
use crate::git::{abort_merge, build_image_diff, image_mime, parse_unified_diff, run_git, run_push, valid_rev, Progress, run_git_output, DiffResult};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LvRef {
    /// 表示名 (main / origin/main / v1.0)
    pub name: String,
    /// 完全な ref 名 (refs/heads/main など)。git に渡すときはこちらを使い、同名のブランチとタグを取り違えない
    pub refname: String,
    /// "local" | "remote" | "tag"
    pub kind: String,
    /// 指しているコミット (注釈付きタグはタグの指すコミット)
    pub target: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub gone: bool,
    pub is_head: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LvRefs {
    pub refs: Vec<LvRef>,
    /// HEAD のコミット (コミットが無いリポジトリでは空)
    pub head: String,
    /// 現在のブランチ (HEAD が分離状態なら None)
    pub head_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LvCommit {
    pub hash: String,
    pub parents: Vec<String>,
    pub subject: String,
    pub author: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LvFile {
    pub path: String,
    pub status: String,
    /// バイナリは None
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LvCompare {
    /// compare にあって base にないコミット (マージで取り込まれる)
    pub compare_only: Vec<LvCommit>,
    /// base にあって compare にないコミット
    pub base_only: Vec<LvCommit>,
    /// base...compare の差分ファイル (共通祖先から compare までの変更)
    pub files: Vec<LvFile>,
    pub merge_base: Option<String>,
    /// merge-tree で予測したコンフリクトのファイル。予測できなかったときは None
    pub conflicts: Option<Vec<String>>,
    /// 予測できなかった理由 (git が古い・履歴に共通祖先がない など)
    pub conflict_error: Option<String>,
}

const LOG_FORMAT: &str = "--format=%H%x1f%P%x1f%s%x1f%an%x1f%at";
const COMPARE_LIMIT: &str = "1000";

fn parse_commits(out: &str) -> Vec<LvCommit> {
    out.lines()
        .filter_map(|line| {
            let f: Vec<&str> = line.split('\x1f').collect();
            if f.len() < 5 {
                return None;
            }
            Some(LvCommit {
                hash: f[0].to_string(),
                parents: f[1].split_whitespace().map(str::to_string).collect(),
                subject: f[2].to_string(),
                author: f[3].to_string(),
                timestamp: f[4].trim().parse().unwrap_or(0),
            })
        })
        .collect()
}

async fn head_commit(repo_path: &str) -> Option<String> {
    run_git(repo_path, &["rev-parse", "-q", "--verify", "HEAD^{commit}"])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

async fn head_branch(repo_path: &str) -> Option<String> {
    run_git(repo_path, &["symbolic-ref", "--short", "-q", "HEAD"])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// ローカル・リモート・タグを、指しているコミット付きで返す
#[tauri::command]
pub async fn lv_list_refs(repo_path: String) -> Result<LvRefs, String> {
    let fmt = "--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)";
    let out = run_git(&repo_path, &["for-each-ref", fmt, "refs/heads", "refs/remotes", "refs/tags"]).await?;
    let mut items: Vec<(LvRef, i64)> = Vec::new();
    for line in out.lines() {
        let p: Vec<&str> = line.split('\x1f').collect();
        if p.len() < 8 {
            continue;
        }
        let refname = p[1].to_string();
        let kind = if refname.starts_with("refs/heads/") {
            "local"
        } else if refname.starts_with("refs/remotes/") {
            // origin/HEAD は別名なので出さない
            if refname.ends_with("/HEAD") {
                continue;
            }
            "remote"
        } else {
            "tag"
        };
        let peeled = p[4].trim();
        let target = if peeled.is_empty() { p[3].trim() } else { peeled }.to_string();
        let (ahead, behind, gone) = if kind == "local" { parse_track(p[6]) } else { (0, 0, false) };
        let upstream = p[5].trim();
        items.push((
            LvRef {
                name: p[2].trim().to_string(),
                refname,
                kind: kind.to_string(),
                target,
                upstream: if upstream.is_empty() { None } else { Some(upstream.to_string()) },
                ahead,
                behind,
                gone,
                is_head: p[0].trim() == "*",
            },
            p[7].trim().parse().unwrap_or(0),
        ));
    }
    // 種類ごとに、現在のブランチを先頭・以降は最終コミットの新しい順
    let order = |k: &str| match k {
        "local" => 0,
        "remote" => 1,
        _ => 2,
    };
    items.sort_by_key(|(r, ts)| (order(&r.kind), !r.is_head, std::cmp::Reverse(*ts)));
    Ok(LvRefs {
        refs: items.into_iter().map(|(r, _)| r).collect(),
        head: head_commit(&repo_path).await.unwrap_or_default(),
        head_branch: head_branch(&repo_path).await,
    })
}

/// refs で指定したブランチ・タグ (完全な ref 名) と HEAD から辿れる履歴。refs が空ならすべてのブランチとタグ。
/// date_order はブランチごとにまとめず、親子関係を保ったまま新しい順に並べる
#[tauri::command]
pub async fn lv_get_log(repo_path: String, refs: Vec<String>, limit: Option<usize>, include_head: Option<bool>, date_order: Option<bool>) -> Result<Vec<LvCommit>, String> {
    let limit = limit.unwrap_or(400).clamp(1, 20000).to_string();
    let order = if date_order.unwrap_or(false) { "--date-order" } else { "--topo-order" };
    let mut args: Vec<String> = vec!["log".into(), order.into(), "-n".into(), limit, LOG_FORMAT.into()];
    if refs.is_empty() {
        // --all は refs/copilot/ 等の非ブランチ ref まで拾うため、表示対象を明示する
        args.extend(["--branches".into(), "--remotes".into(), "--tags".into()]);
    } else {
        for r in &refs {
            args.push(valid_rev(r)?.to_string());
        }
    }
    let has_head = include_head.unwrap_or(true) && head_commit(&repo_path).await.is_some();
    if has_head {
        args.push("HEAD".into());
    }
    if refs.is_empty() && !has_head {
        // まだコミットが無いリポジトリ
        let any = run_git(&repo_path, &["for-each-ref", "--count=1", "refs/heads", "refs/remotes", "refs/tags"]).await?;
        if any.trim().is_empty() {
            return Ok(Vec::new());
        }
    }
    args.push("--".into());
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run_git(&repo_path, &argv).await?;
    Ok(parse_commits(&out))
}

fn parse_numstat(out: &str) -> Vec<(String, Option<u32>, Option<u32>)> {
    out.lines()
        .filter_map(|l| {
            let mut it = l.splitn(3, '\t');
            let a = it.next()?;
            let d = it.next()?;
            let path = it.next()?.to_string();
            Some((path, a.parse().ok(), d.parse().ok()))
        })
        .collect()
}

/// `git merge-tree --write-tree --name-only --no-messages` がコンフリクト (終了コード 1) で返す出力を読む。
/// 1 行目は結果のツリー ID、以降がコンフリクトしたファイル名
fn write_tree_conflicts(out: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for l in out.lines().skip(1).map(str::trim).filter(|l| !l.is_empty()) {
        if !names.iter().any(|n| n == l) {
            names.push(l.to_string());
        }
    }
    names
}

/// 旧形式の `git merge-tree <祖先> <ours> <theirs>` の出力から、コンフリクトになるファイルを拾う。
/// 出力は "changed in both" などの見出しで区切られ、見出しの直後に "  base|our|their <mode> <sha> <path>" が並び、
/// その後に結果の差分が続く。競合マーカーが入る・片方で削除し他方で変更した、のどちらかをコンフリクトとみなす
fn legacy_merge_tree_conflicts(out: &str) -> Vec<String> {
    struct Section {
        title: String,
        entries: Vec<(String, String, String)>, // (役割, sha, パス)
        markers: bool,
    }
    let mut sections: Vec<Section> = Vec::new();
    let mut in_body = false;
    for line in out.lines() {
        let first = line.chars().next();
        let is_body_line = matches!(first, Some('@' | '+' | '-' | ' ')) || line.is_empty();
        if !is_body_line {
            sections.push(Section { title: line.trim().to_string(), entries: Vec::new(), markers: false });
            in_body = false;
            continue;
        }
        let Some(sec) = sections.last_mut() else { continue };
        if line.starts_with("@@") {
            in_body = true;
        } else if in_body {
            if line.starts_with("+<<<<<<< ") {
                sec.markers = true;
            }
        } else if let Some(rest) = line.strip_prefix("  ") {
            // "base   100644 <sha> <path>" (パスには空白を含みうる)
            let mut it = rest.split_whitespace();
            let (Some(role), Some(_mode), Some(sha)) = (it.next(), it.next(), it.next()) else { continue };
            if let Some(pos) = rest.find(sha) {
                let path = rest[pos + sha.len()..].trim_start().to_string();
                sec.entries.push((role.to_string(), sha.to_string(), path));
            }
        }
    }
    let mut names: Vec<String> = Vec::new();
    for s in &sections {
        let sha = |role: &str| s.entries.iter().find(|(r, _, _)| r == role).map(|(_, h, _)| h.as_str());
        let modify_delete = match s.title.as_str() {
            "removed in local" => sha("their").is_some() && sha("their") != sha("base"),
            "removed in remote" => sha("our").is_some() && sha("our") != sha("base"),
            _ => false,
        };
        if s.markers || modify_delete {
            if let Some((_, _, p)) = s.entries.first() {
                if !names.contains(p) {
                    names.push(p.clone());
                }
            }
        }
    }
    names
}

/// 2 つのブランチ (またはコミット) を比べる。base にマージする前提で、取り込まれるコミット・差分・コンフリクト予測を返す
#[tauri::command]
pub async fn lv_compare(repo_path: String, base: String, compare: String) -> Result<LvCompare, String> {
    let base = valid_rev(&base)?;
    let compare = valid_rev(&compare)?;
    let cmp_range = format!("{base}..{compare}");
    let base_range = format!("{compare}..{base}");
    let sym = format!("{base}...{compare}");

    let compare_only = run_git(&repo_path, &["log", "--topo-order", "-n", COMPARE_LIMIT, LOG_FORMAT, &cmp_range, "--"]).await?;
    let base_only = run_git(&repo_path, &["log", "--topo-order", "-n", COMPARE_LIMIT, LOG_FORMAT, &base_range, "--"]).await?;
    let merge_base = run_git(&repo_path, &["merge-base", base, compare])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // 共通祖先が無いと base...compare は使えないため、差分は空にする
    let mut files = Vec::new();
    if merge_base.is_some() {
        let status = run_git(&repo_path, &["diff", "--no-renames", "--name-status", &sym, "--"]).await?;
        let nums = parse_numstat(&run_git(&repo_path, &["diff", "--no-renames", "--numstat", &sym, "--"]).await?);
        for line in status.lines() {
            let Some((st, path)) = line.split_once('\t') else { continue };
            let (a, d) = nums
                .iter()
                .find(|(p, _, _)| p == path)
                .map(|(_, a, d)| (*a, *d))
                .unwrap_or((None, None));
            files.push(LvFile {
                path: path.to_string(),
                status: st.chars().next().unwrap_or('M').to_string(),
                additions: a,
                deletions: d,
            });
        }
    }

    // 作業ツリーに触れずにマージ結果を作ってみる (git 2.38 以降)。終了コード 1 はコンフリクトあり
    let (conflicts, conflict_error) = if merge_base.is_none() {
        (None, Some("共通の祖先がないため、コンフリクトを予測できません".to_string()))
    } else {
        match run_git_output(&repo_path, &["merge-tree", "--write-tree", "--name-only", "--no-messages", base, compare]).await {
            Ok((true, _, _, _)) => (Some(Vec::new()), None),
            Ok((false, 1, out, _)) => (Some(write_tree_conflicts(&out)), None),
            Ok((false, _, _, err)) if err.contains("--write-tree") || err.contains("unknown option") || err.contains("usage:") => {
                // Git 2.37 以前: 旧形式の merge-tree (共通祖先・base・compare の 3 つを渡す) の出力から読み取る
                let mb = merge_base.as_deref().unwrap_or_default();
                match run_git(&repo_path, &["merge-tree", mb, base, compare]).await {
                    Ok(out) => (Some(legacy_merge_tree_conflicts(&out)), None),
                    Err(e) => (None, Some(e)),
                }
            }
            Ok((false, _, _, err)) => (None, Some(err)),
            Err(e) => (None, Some(e)),
        }
    };

    Ok(LvCompare {
        compare_only: parse_commits(&compare_only),
        base_only: parse_commits(&base_only),
        files,
        merge_base,
        conflicts,
        conflict_error,
    })
}

// 共通祖先を経由せず直接比較する。比較先の省略は作業ツリー。
// 改名は削除と追加に分け、一覧と単一パスの差分を一致させる。
async fn revision_diff(repo: &str, from: &str, to: Option<&str>, path: Option<&str>, ignore_ws: bool) -> Result<String, String> {
    let mut args = vec!["diff", "--no-renames", "--no-color"];
    if ignore_ws {
        args.push("-w");
    }
    if path.is_none() {
        args.extend(["--raw", "--numstat", "-z"]);
    }
    for hash in std::iter::once(from).chain(to) {
        if !matches!(hash.len(), 40 | 64) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("コミットハッシュが不正です".into());
        }
        args.push(hash);
    }
    args.push("--");
    args.extend(path);
    run_git(repo, &args).await
}

#[tauri::command]
pub async fn lv_revision_files(repo_path: String, from: String, to: Option<String>) -> Result<Vec<LvFile>, String> {
    let raw = revision_diff(&repo_path, &from, to.as_deref(), None, false).await?;
    // --raw のメタデータとパスの組の後に、--numstat の行数とパスが続く。
    // 1 回の diff で取得し、作業中の変更が一覧と行数の間に入らないようにする。
    let mut fields = raw.split_terminator('\0').peekable();
    let mut files = Vec::new();
    let mut indices = std::collections::HashMap::new();
    while fields.peek().is_some_and(|field| field.starts_with(':')) {
        let meta = fields.next().unwrap();
        let path = fields.next().ok_or("差分のファイル名を取得できませんでした")?;
        let status = meta.split_whitespace().last().unwrap_or("M");
        indices.insert(path, files.len());
        files.push(LvFile { path: path.into(), status: status.into(), additions: None, deletions: None });
    }
    for field in fields {
        let mut parts = field.splitn(3, '\t');
        if let (Some(add), Some(del), Some(path)) = (parts.next(), parts.next(), parts.next()) {
            if let Some(&i) = indices.get(path) {
                files[i].additions = add.parse().ok();
                files[i].deletions = del.parse().ok();
            }
        }
    }
    Ok(files)
}

#[tauri::command]
pub async fn lv_revision_diff(
    repo_path: String,
    from: String,
    to: Option<String>,
    file_path: String,
    ignore_whitespace: Option<bool>,
) -> Result<DiffResult, String> {
    let raw = revision_diff(&repo_path, &from, to.as_deref(), Some(&file_path), ignore_whitespace.unwrap_or(false)).await?;
    let target = to.as_ref().map_or("作業ツリー", |hash| &hash[..7]);
    let mut res = parse_unified_diff(format!("{} → {target} · {file_path}", &from[..7]), &raw);
    if res.is_binary && image_mime(&file_path).is_some() {
        let before = format!("{from}:{file_path}");
        let after = to.as_ref().map(|h| format!("{h}:{file_path}"));
        res.image_diff = build_image_diff(&repo_path, &file_path, Some(&before), after.as_deref(), to.is_none()).await;
    }
    Ok(res)
}

/// base...compare での 1 ファイルの差分
#[tauri::command]
pub async fn lv_compare_file_diff(
    repo_path: String,
    base: String,
    compare: String,
    file_path: String,
    ignore_whitespace: Option<bool>,
) -> Result<DiffResult, String> {
    let base = valid_rev(&base)?;
    let compare = valid_rev(&compare)?;
    let sym = format!("{base}...{compare}");
    let mut args = vec!["diff"];
    if ignore_whitespace.unwrap_or(false) {
        args.push("-w");
    }
    args.extend([&sym, "--", &file_path]);
    let raw = run_git(&repo_path, &args).await?;
    let mut res = parse_unified_diff(format!("{base}...{compare} · {file_path}"), &raw);
    if res.is_binary && image_mime(&file_path).is_some() {
        let mb = run_git(&repo_path, &["merge-base", base, compare])
            .await
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let before = mb.map(|m| format!("{m}:{file_path}"));
        let after = format!("{compare}:{file_path}");
        res.image_diff = build_image_diff(&repo_path, &file_path, before.as_deref(), Some(&after), false).await;
    }
    Ok(res)
}

async fn conflict_error(repo_path: &str, e: String) -> String {
    let unmerged = run_git(repo_path, &["diff", "--name-only", "--diff-filter=U"]).await.unwrap_or_default();
    if unmerged.trim().is_empty() {
        e
    } else {
        let files: Vec<&str> = unmerged.lines().take(10).collect();
        format!("CONFLICT:{}", files.join("\n"))
    }
}

/// target を base (ローカルブランチ) にマージする。base が現在のブランチでなければ先に切り替える。
/// method: "merge" | "no-ff" | "ff-only" | "squash"。競合時は "CONFLICT:" で始まるエラー
#[tauri::command]
pub async fn lv_merge(repo_path: String, base: String, target: String, method: String) -> Result<String, String> {
    let base = valid_rev(&base)?.to_string();
    let target = valid_rev(&target)?.to_string();
    let flag = match method.as_str() {
        "merge" => None,
        "no-ff" => Some("--no-ff"),
        "ff-only" => Some("--ff-only"),
        "squash" => Some("--squash"),
        _ => return Err("不正なマージ方式です".into()),
    };
    if run_git(&repo_path, &["rev-parse", "-q", "--verify", &format!("refs/heads/{base}")]).await.is_err() {
        return Err(format!("マージ先 {base} はローカルブランチではありません"));
    }
    if method == "squash" {
        let staged = run_git(&repo_path, &["diff", "--cached", "--name-only"]).await?;
        if !staged.trim().is_empty() {
            return Err("ステージ済みの変更があるため Squash マージできません。先にコミットするかステージを解除してください".into());
        }
    }
    if head_branch(&repo_path).await.as_deref() != Some(base.as_str()) {
        run_git(&repo_path, &["checkout", &base]).await.map_err(|e| format!("{base} に切り替えられませんでした: {e}"))?;
    }
    let mut args = vec!["merge", "--no-edit"];
    if let Some(f) = flag {
        args.push(f);
    }
    args.push(&target);
    let out = match run_git(&repo_path, &args).await {
        Ok(o) => o,
        Err(e) => return Err(conflict_error(&repo_path, e).await),
    };
    if method == "squash" {
        // --squash は変更をステージするだけなので、用意されたメッセージ (SQUASH_MSG) でコミットする
        let staged = !run_git(&repo_path, &["diff", "--cached", "--name-only"]).await?.trim().is_empty();
        if staged {
            return run_git(&repo_path, &["commit", "--no-edit"]).await;
        }
    }
    Ok(out)
}

/// マージを中止する (--squash 中断時のみ reset --merge へフォールバック)
#[tauri::command]
pub async fn lv_merge_abort(repo_path: String) -> Result<String, String> {
    abort_merge(&repo_path).await
}

/// 現在のブランチを onto の上へリベースする。競合時は "CONFLICT:" で始まるエラー
#[tauri::command]
pub async fn lv_rebase(repo_path: String, onto: String) -> Result<String, String> {
    let onto = valid_rev(&onto)?;
    if head_branch(&repo_path).await.is_none() {
        return Err("HEAD が分離状態のためリベースできません。ブランチに切り替えてください".into());
    }
    match run_git(&repo_path, &["rebase", onto]).await {
        Ok(o) => Ok(o),
        Err(e) => Err(conflict_error(&repo_path, e).await),
    }
}

#[tauri::command]
pub async fn lv_rebase_abort(repo_path: String) -> Result<String, String> {
    run_git(&repo_path, &["rebase", "--abort"]).await
}

/// 指定したローカルブランチを Push する (上流が無ければ origin へ -u 付きで)。
/// `force_with_lease` が true の場合は `--force-with-lease` を付ける。
#[tauri::command]
pub async fn lv_push_branch(
    repo_path: String,
    name: String,
    progress: Progress,
    force_with_lease: Option<bool>,
) -> Result<String, String> {
    let force = force_with_lease.unwrap_or(false);
    let name = valid_rev(&name)?;
    let upstream = run_git(&repo_path, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", &format!("{name}@{{u}}")])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(up) = upstream {
        let (remote, branch) = up.split_once('/').ok_or_else(|| "上流ブランチ名が不正です".to_string())?;
        let refspec = format!("{name}:{branch}");
        return if force {
            run_push(&repo_path, &["--force-with-lease", remote, &refspec], progress).await
        } else {
            run_push(&repo_path, &[remote, &refspec], progress).await
        };
    }
    let remotes = run_git(&repo_path, &["remote"]).await.unwrap_or_default();
    let names: Vec<&str> = remotes.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let remote = if names.contains(&"origin") {
        "origin"
    } else {
        *names.first().ok_or_else(|| "リモートが設定されていません".to_string())?
    };
    if force {
        run_push(&repo_path, &["--force-with-lease", "-u", remote, name], progress).await
    } else {
        run_push(&repo_path, &["-u", remote, name], progress).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn sh(dir: &Path, args: &[&str]) -> String {
        let o = std::process::Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).to_string()
    }

    fn commit(dir: &Path, file: &str, body: &str, msg: &str) {
        std::fs::write(dir.join(file), body).unwrap();
        sh(dir, &["add", "."]);
        sh(dir, &["commit", "-qm", msg]);
    }

    #[test]
    fn rejects_option_like_revs() {
        for bad in ["", "-x", "--output=a", "a b", "a..b", "a\nb"] {
            assert!(valid_rev(bad).is_err(), "{bad:?}");
        }
        assert!(valid_rev("feature/log-view").is_ok());
        assert!(valid_rev("refs/heads/main").is_ok());
    }

    #[test]
    fn parses_write_tree_output() {
        let out = "3f2a9c0d1e4b5a6978877665544332211aabbccd\na.txt\nsub/b c.txt\na.txt\n\n";
        assert_eq!(write_tree_conflicts(out), ["a.txt", "sub/b c.txt"]);
        assert!(write_tree_conflicts("3f2a9c0d1e4b5a6978877665544332211aabbccd\n").is_empty());
    }

    #[test]
    fn parses_legacy_merge_tree() {
        let out = "changed in both\n  base   100644 01e7 a.txt\n  our    100644 e956 a.txt\n  their  100644 425b a.txt\n@@ -1,3 +1,7 @@\n 1\n+<<<<<<< .our\n M\n+=======\n+F\n+>>>>>>> .their\n 3\n\
removed in local\n  base   100644 587b d d.txt\n  their  100644 975f d d.txt\n\
changed in both\n  base   100644 aaaa ok.txt\n  our    100644 bbbb ok.txt\n  their  100644 cccc ok.txt\n@@ -1,2 +1,2 @@\n-x\n+  base   100644 ffff fake.txt\n\
added in remote\n  their  100644 8ba3 new.txt\n@@ -0,0 +1 @@\n+n\n";
        assert_eq!(legacy_merge_tree_conflicts(out), ["a.txt", "d d.txt"]);
    }

    /// 比較 (取り込まれるコミット・差分・コンフリクト予測) とマージの一連の流れ
    #[test]
    fn compare_and_merge() {
        let dir = std::env::temp_dir().join(format!("sidegit_lv_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q", "-b", "main"]);
        sh(&dir, &["config", "user.email", "t@t"]);
        sh(&dir, &["config", "user.name", "t"]);
        commit(&dir, "a.txt", "1\n", "init");
        sh(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "b.txt", "feat\n", "feat: b");
        commit(&dir, "a.txt", "feat\n", "feat: a");
        sh(&dir, &["checkout", "-q", "main"]);
        commit(&dir, "c.txt", "main\n", "main: c");
        let repo = dir.to_str().unwrap().to_string();

        tauri::async_runtime::block_on(async {
            let refs = lv_list_refs(repo.clone()).await.unwrap();
            assert_eq!(refs.head_branch.as_deref(), Some("main"));
            assert!(refs.refs.iter().any(|r| r.name == "feat" && r.kind == "local"));

            let log = lv_get_log(repo.clone(), vec!["refs/heads/feat".into()], None, None, None).await.unwrap();
            assert_eq!(log.len(), 4, "feat と HEAD から辿れるコミット");
            let only = lv_get_log(repo.clone(), vec!["refs/heads/feat".into()], None, Some(false), Some(true)).await.unwrap();
            assert_eq!(only.len(), 3);
            assert_eq!(only[0].subject, "feat: a");
            assert_eq!(lv_list_refs(repo.clone()).await.unwrap().head_branch.as_deref(), Some("main"));

            let feat = only[0].hash.clone();
            let files = lv_revision_files(repo.clone(), refs.head.clone(), Some(feat.clone())).await.unwrap();
            assert_eq!(files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect::<Vec<_>>(),
                       [("a.txt", "M"), ("b.txt", "A"), ("c.txt", "D")]);
            assert_eq!(files.iter().map(|f| (f.additions, f.deletions)).collect::<Vec<_>>(),
                       [(Some(1), Some(1)), (Some(1), Some(0)), (Some(0), Some(1))]);
            let deleted = lv_revision_diff(repo.clone(), refs.head.clone(), Some(feat), "c.txt".into(), None).await.unwrap();
            assert_eq!((deleted.additions, deleted.deletions), (0, 1));

            let c = lv_compare(repo.clone(), "main".into(), "feat".into()).await.unwrap();
            assert_eq!(c.compare_only.len(), 2);
            assert_eq!(c.base_only.len(), 1);
            let mut paths: Vec<&str> = c.files.iter().map(|f| f.path.as_str()).collect();
            paths.sort();
            assert_eq!(paths, ["a.txt", "b.txt"]);
            assert_eq!(c.conflict_error, None);
            assert_eq!(c.conflicts.as_deref(), Some(&[][..]));

            let d = lv_compare_file_diff(repo.clone(), "main".into(), "feat".into(), "a.txt".into(), None).await.unwrap();
            assert_eq!((d.additions, d.deletions), (1, 1));

            lv_merge(repo.clone(), "main".into(), "feat".into(), "no-ff".into()).await.unwrap();
            let parents = sh(&dir, &["rev-list", "--parents", "-n", "1", "HEAD"]);
            assert_eq!(parents.split_whitespace().count(), 3, "マージコミットができる");
            let head = lv_list_refs(repo.clone()).await.unwrap().head;
            assert!(lv_revision_files(repo.clone(), head.clone(), None).await.unwrap().is_empty());
            std::fs::write(dir.join("a.txt"), "index\n").unwrap();
            sh(&dir, &["add", "a.txt"]);
            std::fs::write(dir.join("a.txt"), "work\nmore\n").unwrap();
            std::fs::write(dir.join("画像 1.bin"), [0, 1, 2]).unwrap();
            sh(&dir, &["add", "画像 1.bin"]);
            let files = lv_revision_files(repo.clone(), head.clone(), None).await.unwrap();
            assert_eq!((files[0].additions, files[0].deletions), (Some(2), Some(1)));
            assert_eq!(files[1].path, "画像 1.bin");
            assert_eq!((files[1].additions, files[1].deletions), (None, None));
            assert_eq!(files[0].path, "a.txt");
            let diff = lv_revision_diff(repo.clone(), head, None, "a.txt".into(), None).await.unwrap();
            assert_eq!((diff.additions, diff.deletions), (2, 1));
        });
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn predicts_conflicts() {
        let dir = std::env::temp_dir().join(format!("sidegit_lv_conf_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q", "-b", "main"]);
        sh(&dir, &["config", "user.email", "t@t"]);
        sh(&dir, &["config", "user.name", "t"]);
        commit(&dir, "a.txt", "1\n", "init");
        sh(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "a.txt", "feat\n", "feat");
        sh(&dir, &["checkout", "-q", "main"]);
        commit(&dir, "a.txt", "main\n", "main");
        let repo = dir.to_str().unwrap().to_string();
        tauri::async_runtime::block_on(async {
            let c = lv_compare(repo.clone(), "main".into(), "feat".into()).await.unwrap();
            assert_eq!(c.conflict_error, None);
            assert_eq!(c.conflicts, Some(vec!["a.txt".to_string()]));
            let e = lv_merge(repo.clone(), "main".into(), "feat".into(), "merge".into()).await.unwrap_err();
            assert!(e.starts_with("CONFLICT:"), "{e}");
            lv_merge_abort(repo.clone()).await.unwrap();

            // 既存のステージ変更があるときは squash マージを拒否し、非マージ時の abort で消さない
            std::fs::write(dir.join("staged.txt"), "keep\n").unwrap();
            sh(&dir, &["add", "staged.txt"]);
            assert!(lv_merge(repo.clone(), "main".into(), "feat".into(), "squash".into()).await.is_err());
            assert!(lv_merge_abort(repo.clone()).await.is_err());
            assert_eq!(sh(&dir, &["diff", "--cached", "--name-only"]).trim(), "staged.txt");
            sh(&dir, &["rm", "--cached", "-f", "staged.txt"]);
            let _ = std::fs::remove_file(dir.join("staged.txt"));

            // squash マージ競合時 (MERGE_HEAD なし・SQUASH_MSG あり) は abort できる
            let e = lv_merge(repo.clone(), "main".into(), "feat".into(), "squash".into()).await.unwrap_err();
            assert!(e.starts_with("CONFLICT:"), "{e}");
            assert!(dir.join(".git").join("SQUASH_MSG").is_file());
            lv_merge_abort(repo.clone()).await.unwrap();
            assert!(!dir.join(".git").join("SQUASH_MSG").is_file());
        });
        let _ = std::fs::remove_dir_all(&dir);
    }
}
