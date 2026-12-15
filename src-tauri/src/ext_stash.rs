// Feature module: stash / undo last commit
use crate::git::run_git;
use serde::Serialize;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: usize,
    pub sha: String,
    pub short_sha: String,
    pub message: String,
    pub branch: String,
    pub time: i64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UndoInfo {
    pub has_parent: bool,
    pub on_upstream: bool,
    pub message: String,
}

/// "On branch: msg" / "WIP on branch: sha subject" を (branch, message) に分解する
fn parse_stash_subject(gs: &str) -> (String, String) {
    let (rest, wip) = if let Some(r) = gs.strip_prefix("WIP on ") {
        (r, true)
    } else if let Some(r) = gs.strip_prefix("On ") {
        (r, false)
    } else {
        return (String::new(), gs.to_string());
    };
    match rest.split_once(": ") {
        Some((branch, msg)) => {
            let msg = if wip {
                // "<sha> <subject>" の sha を落として "WIP: subject" 形式にする
                let subject = msg.split_once(' ').map(|(_, s)| s).unwrap_or(msg);
                format!("WIP: {subject}")
            } else {
                msg.to_string()
            };
            (branch.to_string(), msg)
        }
        None => (rest.to_string(), String::new()),
    }
}

#[tauri::command]
pub async fn stash_list(repo_path: String) -> Result<Vec<StashEntry>, String> {
    let out = run_git(
        &repo_path,
        &["stash", "list", "--format=%H%x1f%ct%x1f%gs"],
    )
    .await?;
    let mut list = Vec::new();
    for (i, line) in out.lines().enumerate() {
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() < 3 {
            continue;
        }
        let (branch, message) = parse_stash_subject(parts[2]);
        list.push(StashEntry {
            index: i,
            sha: parts[0].to_string(),
            short_sha: parts[0].chars().take(7).collect(),
            message,
            branch,
            time: parts[1].parse().unwrap_or(0),
        });
    }
    Ok(list)
}

#[tauri::command]
pub async fn stash_push_ext(
    repo_path: String,
    message: Option<String>,
    include_untracked: Option<bool>,
) -> Result<String, String> {
    let mut args: Vec<&str> = vec!["stash", "push"];
    if include_untracked.unwrap_or(false) {
        args.push("--include-untracked");
    }
    let msg = message.unwrap_or_default();
    let msg = msg.trim();
    if !msg.is_empty() {
        args.push("-m");
        args.push(msg);
    }
    // Git 2.37 では --literal-pathspecs が stash 内部の未追跡ファイルの
    // 片付けを妨げる。ここではファイル名を引数に渡さない。
    let out = crate::git::run_git_glob(&repo_path, &args).await?;
    if out.contains("No local changes to save") {
        return Err("退避する変更がありません".to_string());
    }
    Ok(out)
}

async fn conflict_error(repo_path: &str, err: String, op: &str) -> String {
    let files = run_git(repo_path, &["diff", "--name-only", "--diff-filter=U"])
        .await
        .unwrap_or_default();
    let files: Vec<&str> = files.lines().filter(|l| !l.trim().is_empty()).collect();
    if !files.is_empty() || err.to_lowercase().contains("conflict") {
        let mut msg = format!(
            "スタッシュの{op}で競合が発生しました。競合を解消してください (スタッシュは残されています)。"
        );
        if !files.is_empty() {
            msg.push_str("\n競合ファイル:\n");
            msg.push_str(&files.join("\n"));
        }
        msg.push_str(&format!("\n\n{err}"));
        msg
    } else {
        err
    }
}

/// stash@{index} が UI に表示していたスタッシュ (sha) と同じかを確かめてから参照名を返す。
/// 一覧が古いまま操作して、別のスタッシュを消してしまうのを防ぐ
async fn verified_stash_ref(repo_path: &str, index: usize, sha: Option<&str>) -> Result<String, String> {
    let r = format!("stash@{{{index}}}");
    if let Some(expected) = sha.map(str::trim).filter(|s| !s.is_empty()) {
        let actual = run_git(repo_path, &["rev-parse", "--verify", "--quiet", &r])
            .await
            .map(|o| o.trim().to_string())
            .unwrap_or_default();
        if !actual.eq_ignore_ascii_case(expected) {
            return Err("スタッシュの一覧が更新されています。一覧を開き直してからもう一度操作してください".to_string());
        }
    }
    Ok(r)
}

#[tauri::command]
pub async fn stash_pop(repo_path: String, index: usize, sha: Option<String>) -> Result<String, String> {
    let r = verified_stash_ref(&repo_path, index, sha.as_deref()).await?;
    match run_git(&repo_path, &["stash", "pop", &r]).await {
        Ok(o) => Ok(o),
        Err(e) => Err(conflict_error(&repo_path, e, "復元 (pop)").await),
    }
}

#[tauri::command]
pub async fn stash_apply(repo_path: String, index: usize, sha: Option<String>) -> Result<String, String> {
    let r = verified_stash_ref(&repo_path, index, sha.as_deref()).await?;
    match run_git(&repo_path, &["stash", "apply", &r]).await {
        Ok(o) => Ok(o),
        Err(e) => Err(conflict_error(&repo_path, e, "適用 (apply)").await),
    }
}

#[tauri::command]
pub async fn stash_drop(repo_path: String, index: usize, sha: Option<String>) -> Result<String, String> {
    let r = verified_stash_ref(&repo_path, index, sha.as_deref()).await?;
    run_git(&repo_path, &["stash", "drop", &r]).await
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct Receipt {
    pub head: String,
    branch: String,
}

async fn local_branch(repo: &str) -> Result<String, String> {
    let branch = run_git(repo, &["symbolic-ref", "HEAD"]).await?;
    if !branch.starts_with("refs/heads/") {
        return Err("ローカルブランチではありません".into());
    }
    Ok(branch.trim().into())
}

pub async fn commit_with_receipt(
    repo: &str,
    message: &str,
    amend: bool,
) -> Result<Option<Receipt>, String> {
    let branch = local_branch(repo).await.ok();
    let parent = run_git(repo, &["rev-parse", "--verify", "HEAD"]).await.ok();
    let output = crate::git::commit_changes(repo, message, amend).await?;
    // A successful commit must stay successful even if HEAD changed during a hook.
    if let (false, Some(branch), Some(parent)) = (amend, branch, parent) {
        if let Ok(log) = run_git(repo, &["log", "-1", "--format=%H %P"]).await {
            if let Some((head, parents)) = log.trim().split_once(' ') {
                let short = output.lines().find_map(|s| {
                    s.strip_prefix('[')?
                        .split_once("] ")?
                        .0
                        .split_whitespace()
                        .last()
                });
                if parents == parent.trim()
                    && short.is_some_and(|id| id.len() >= 4 && head.starts_with(id))
                {
                    return Ok(Some(Receipt {
                        branch,
                        head: head.into(),
                    }));
                }
            }
        }
    }
    Ok(None)
}

#[tauri::command]
pub async fn undo_recent_commit(repo_path: String, receipt: Receipt) -> Result<String, String> {
    let repo = &repo_path;
    if local_branch(repo).await? != receipt.branch
        || run_git(repo, &["rev-parse", "HEAD"]).await?.trim() != receipt.head
    {
        return Err("ブランチまたは HEAD が変わったため取り消せません".into());
    }
    let dir = run_git(repo, &["rev-parse", "--absolute-git-dir"]).await?;
    if [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
    ]
    .iter()
    .any(|p| std::path::Path::new(dir.trim()).join(p).exists())
    {
        return Err("Git 操作中は取り消せません".into());
    }
    if !run_git(repo, &["branch", "-r", "--contains", &receipt.head])
        .await?
        .trim()
        .is_empty()
    {
        return Err("Push 済みのため取り消せません".into());
    }
    let parent = run_git(repo, &["log", "-1", "--format=%P", &receipt.head]).await?;
    if parent.split_whitespace().count() != 1 {
        return Err("通常のコミットだけ取り消せます".into());
    }
    let message = run_git(repo, &["log", "-1", "--format=%B", &receipt.head]).await?;
    // Compare-and-swap the exact branch, preserving both index and working tree.
    run_git(
        repo,
        &[
            "update-ref",
            "-m",
            "SideGit: undo commit",
            &receipt.branch,
            parent.trim(),
            &receipt.head,
        ],
    )
    .await?;
    Ok(message.trim_end().into())
}

/// 直前のコミットを取り消せるか / push 済みかを調べる
#[tauri::command]
pub async fn undo_commit_info(repo_path: String) -> Result<UndoInfo, String> {
    let has_parent = run_git(&repo_path, &["rev-parse", "--verify", "--quiet", "HEAD~1"])
        .await
        .is_ok();
    let on_upstream = run_git(&repo_path, &["branch", "-r", "--contains", "HEAD"])
        .await
        .map(|o| o.lines().any(|l| !l.trim().is_empty() && !l.contains("->")))
        .unwrap_or(false);
    let message = run_git(&repo_path, &["log", "-1", "--format=%B"])
        .await
        .map(|m| m.trim_end().to_string())
        .unwrap_or_default();
    Ok(UndoInfo {
        has_parent,
        on_upstream,
        message,
    })
}

/// git reset --soft HEAD~1 (変更はステージされたまま残る)。取り消したコミットのメッセージを返す
#[tauri::command]
pub async fn undo_last_commit(repo_path: String) -> Result<String, String> {
    let message = run_git(&repo_path, &["log", "-1", "--format=%B"])
        .await
        .map(|m| m.trim_end().to_string())?;
    run_git(&repo_path, &["reset", "--soft", "HEAD~1"]).await?;
    Ok(message)
}
