// Feature module: branches (see feat/expansion plan)
use crate::git::{run_git, run_push, Progress};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: String,
    pub is_current: bool,
    pub is_remote: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub gone: bool,
    pub commit_ts: i64,
}

pub(crate) fn parse_track(track: &str) -> (u32, u32, bool) {
    let t = track.trim().trim_start_matches('[').trim_end_matches(']');
    if t == "gone" {
        return (0, 0, true);
    }
    let (mut ahead, mut behind) = (0u32, 0u32);
    for part in t.split(',') {
        let part = part.trim();
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.trim().parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.trim().parse().unwrap_or(0);
        }
    }
    (ahead, behind, false)
}

async fn current_branch(repo_path: &str) -> Option<String> {
    run_git(repo_path, &["symbolic-ref", "--short", "-q", "HEAD"])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn validate_name(name: &str) -> Result<&str, String> {
    let n = name.trim();
    if n.is_empty() {
        return Err("ブランチ名を入力してください".to_string());
    }
    if n.starts_with('-') {
        return Err("ブランチ名の先頭に - は使えません".to_string());
    }
    Ok(n)
}

/// ローカル/リモートのブランチ一覧 (upstream との ahead/behind と最終コミット時刻付き)。
/// 現在のブランチが先頭、以降は最終コミットの新しい順。
#[tauri::command]
pub async fn ext_list_branches(repo_path: String) -> Result<Vec<BranchInfo>, String> {
    let fmt = "--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)";
    let out = run_git(
        &repo_path,
        &["for-each-ref", fmt, "refs/heads", "refs/remotes"],
    )
    .await?;

    let mut locals: Vec<BranchInfo> = Vec::new();
    let mut remotes: Vec<BranchInfo> = Vec::new();
    let mut local_names = HashSet::new();

    for line in out.lines() {
        let p: Vec<&str> = line.split('\x1f').collect();
        if p.len() < 6 {
            continue;
        }
        let refname = p[1];
        let name = p[2].trim().to_string();
        if name.is_empty() {
            continue;
        }
        let ts = p[5].trim().parse().unwrap_or(0);
        if refname.starts_with("refs/remotes/") {
            if name.ends_with("/HEAD") || !name.contains('/') {
                continue;
            }
            remotes.push(BranchInfo {
                name,
                is_current: false,
                is_remote: true,
                upstream: None,
                ahead: 0,
                behind: 0,
                gone: false,
                commit_ts: ts,
            });
        } else {
            let up = p[3].trim();
            let (ahead, behind, gone) = parse_track(p[4]);
            local_names.insert(name.clone());
            locals.push(BranchInfo {
                name,
                is_current: p[0].trim() == "*",
                is_remote: false,
                upstream: if up.is_empty() { None } else { Some(up.to_string()) },
                ahead,
                behind,
                gone,
                commit_ts: ts,
            });
        }
    }
    // 同名ローカルがあるリモートは重複表示を抑える
    remotes.retain(|r| {
        let short = r.name.split_once('/').map(|(_, s)| s).unwrap_or(&r.name);
        !local_names.contains(short)
    });
    let key = |b: &BranchInfo| (!b.is_current, std::cmp::Reverse(b.commit_ts));
    locals.sort_by_key(key);
    remotes.sort_by_key(key);
    locals.extend(remotes);
    Ok(locals)
}

/// 上流が無いブランチは `push -u <remote> <branch>` で Push する。
/// `force_with_lease` が true の場合は `--force-with-lease` を付ける。
#[tauri::command]
pub async fn ext_push_branch(
    repo_path: String,
    progress: Progress,
    force_with_lease: Option<bool>,
) -> Result<String, String> {
    let force = force_with_lease.unwrap_or(false);
    let branch = current_branch(&repo_path)
        .await
        .ok_or_else(|| "HEAD が分離状態のため Push できません。ブランチに切り替えてください".to_string())?;
    let has_upstream = run_git(&repo_path, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        .await
        .is_ok();
    if has_upstream {
        let extra: &[&str] = if force { &["--force-with-lease"] } else { &[] };
        return run_push(&repo_path, extra, progress).await;
    }
    let remotes = run_git(&repo_path, &["remote"]).await.unwrap_or_default();
    let names: Vec<&str> = remotes.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
    let remote = if names.contains(&"origin") {
        "origin"
    } else {
        *names
            .first()
            .ok_or_else(|| "リモートが設定されていません".to_string())?
    };
    if force {
        run_push(&repo_path, &["--force-with-lease", "-u", remote, &branch], progress).await
    } else {
        run_push(&repo_path, &["-u", remote, &branch], progress).await
    }
}

/// ブランチ削除。-d で未マージ拒否された場合は "UNMERGED:" で始まるエラーを返す。
#[tauri::command]
pub async fn ext_delete_branch(repo_path: String, name: String, force: bool) -> Result<String, String> {
    let name = validate_name(&name)?.to_string();
    if current_branch(&repo_path).await.as_deref() == Some(name.as_str()) {
        return Err("現在のブランチは削除できません。先に別のブランチへ切り替えてください".to_string());
    }
    if force {
        return run_git(&repo_path, &["branch", "-D", &name]).await;
    }
    match run_git(&repo_path, &["branch", "-d", &name]).await {
        Ok(o) => Ok(o),
        Err(e) => {
            let unmerged = e.contains("not fully merged")
                || (run_git(&repo_path, &["rev-parse", "--verify", "-q", &format!("refs/heads/{name}")])
                    .await
                    .is_ok()
                    && run_git(&repo_path, &["merge-base", "--is-ancestor", &name, "HEAD"])
                        .await
                        .is_err());
            if unmerged {
                Err(format!("UNMERGED:{e}"))
            } else {
                Err(e)
            }
        }
    }
}

/// リモートブランチ削除 (`origin/foo` → `git push origin --delete refs/heads/foo`)
/// 同名タグが存在する場合の曖昧さや誤削除を防ぐため `refs/heads/` を明示する。
#[tauri::command]
pub async fn ext_delete_remote_branch(repo_path: String, name: String) -> Result<String, String> {
    let (remote, branch) = name
        .split_once('/')
        .ok_or_else(|| "リモートブランチ名が不正です".to_string())?;
    let remote = validate_name(remote)?;
    let branch = validate_name(branch)?;
    let refspec = format!("refs/heads/{branch}");
    run_git(&repo_path, &["push", remote, "--delete", &refspec]).await
}

#[tauri::command]
pub async fn ext_rename_branch(repo_path: String, old_name: String, new_name: String) -> Result<String, String> {
    let new_name = validate_name(&new_name)?.to_string();
    let old_name = validate_name(&old_name)?.to_string();
    run_git(&repo_path, &["branch", "-m", &old_name, &new_name]).await
}

/// start_point から新規ブランチを作成して切り替える
#[tauri::command]
pub async fn ext_create_branch_from(repo_path: String, new_name: String, start_point: String) -> Result<String, String> {
    let new_name = validate_name(&new_name)?.to_string();
    let start = validate_name(&start_point)?.to_string();
    run_git(&repo_path, &["checkout", "-b", &new_name, &start]).await
}

/// 指定ブランチを現在のブランチへマージ。競合時は "CONFLICT:" で始まるエラーを返す。
#[tauri::command]
pub async fn ext_merge_branch(repo_path: String, name: String) -> Result<String, String> {
    let name = validate_name(&name)?.to_string();
    match run_git(&repo_path, &["merge", "--no-edit", &name]).await {
        Ok(o) => Ok(o),
        Err(e) => {
            let unmerged = run_git(&repo_path, &["diff", "--name-only", "--diff-filter=U"])
                .await
                .unwrap_or_default();
            if unmerged.trim().is_empty() {
                Err(e)
            } else {
                let files: Vec<&str> = unmerged.lines().take(10).collect();
                Err(format!("CONFLICT:{}", files.join("\n")))
            }
        }
    }
}

#[tauri::command]
pub async fn ext_merge_abort(repo_path: String) -> Result<String, String> {
    run_git(&repo_path, &["merge", "--abort"]).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    fn sh(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).to_string()
    }

    #[test]
    fn delete_remote_branch_preserves_same_name_tag() {
        let dir = std::env::temp_dir().join(format!("sidegit_del_remote_br_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "--bare", "-q", "origin.git"]);
        sh(&dir, &["clone", "-q", "origin.git", "work"]);
        let work = dir.join("work");
        sh(&work, &["config", "user.email", "t@t"]);
        sh(&work, &["config", "user.name", "t"]);
        std::fs::write(work.join("a.txt"), "1\n").unwrap();
        sh(&work, &["add", "a.txt"]);
        sh(&work, &["commit", "-qm", "init"]);
        sh(&work, &["branch", "v1"]);
        sh(&work, &["tag", "v1"]);
        sh(&work, &["push", "-q", "origin", "refs/heads/v1", "refs/tags/v1"]);

        tauri::async_runtime::block_on(async {
            ext_delete_remote_branch(work.to_str().unwrap().into(), "origin/v1".into())
                .await
                .unwrap();
        });

        let origin = dir.join("origin.git");
        let refs = sh(&origin, &["for-each-ref", "--format=%(refname)"]);
        assert!(!refs.lines().any(|l| l == "refs/heads/v1"), "ブランチは削除されること: {refs}");
        assert!(refs.lines().any(|l| l == "refs/tags/v1"), "同名タグは残ること: {refs}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ext_list_branches_propagates_git_errors() {
        let dir = std::env::temp_dir().join(format!("sidegit_ext_br_err_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let res = tauri::async_runtime::block_on(ext_list_branches(dir.to_str().unwrap().into()));
        assert!(res.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
