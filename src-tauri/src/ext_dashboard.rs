// Feature module: multi-repo dashboard, tray summary, new-commit notifications
use crate::git::run_git;
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;
use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;
use tokio::sync::Semaphore;

const MAX_CONCURRENCY: usize = 4;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RepoSummary {
    pub path: String,
    pub branch: String,
    pub upstream: String,
    pub ahead: u32,
    pub behind: u32,
    pub changes: u32,
    pub detached: bool,
    pub error: Option<String>,
}

fn parse_status(path: &str, out: &str) -> RepoSummary {
    let mut s = RepoSummary {
        path: path.to_string(),
        ..Default::default()
    };
    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            if rest == "(detached)" {
                s.detached = true;
                s.branch = "(detached)".to_string();
            } else {
                s.branch = rest.to_string();
            }
        } else if let Some(rest) = line.strip_prefix("# branch.upstream ") {
            s.upstream = rest.to_string();
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for tok in rest.split_whitespace() {
                if let Some(n) = tok.strip_prefix('+') {
                    s.ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = tok.strip_prefix('-') {
                    s.behind = n.parse().unwrap_or(0);
                }
            }
        } else if line.starts_with("1 ")
            || line.starts_with("2 ")
            || line.starts_with("u ")
            || line.starts_with("? ")
        {
            s.changes += 1;
        }
    }
    s
}

async fn summarize(path: String) -> RepoSummary {
    if !Path::new(&path).is_dir() {
        return RepoSummary {
            path,
            error: Some("フォルダが見つかりません".to_string()),
            ..Default::default()
        };
    }
    match run_git(
        &path,
        &["--no-optional-locks", "status", "--porcelain=v2", "--branch"],
    )
    .await
    {
        Ok(out) => parse_status(&path, &out),
        Err(e) => RepoSummary {
            path,
            error: Some(e.lines().next().unwrap_or("取得できませんでした").to_string()),
            ..Default::default()
        },
    }
}

/// 登録リポジトリの軽量サマリを並列 (上限付き) で取得する。結果は入力順。
#[tauri::command]
pub async fn get_repos_summary(repo_paths: Vec<String>) -> Result<Vec<RepoSummary>, String> {
    let sem = Arc::new(Semaphore::new(MAX_CONCURRENCY));
    let mut handles = Vec::with_capacity(repo_paths.len());
    for p in repo_paths.iter().cloned() {
        let sem = sem.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            summarize(p).await
        }));
    }
    let mut out = Vec::with_capacity(handles.len());
    for (h, p) in handles.into_iter().zip(repo_paths) {
        out.push(h.await.unwrap_or_else(|_| RepoSummary {
            path: p,
            error: Some("取得に失敗しました".to_string()),
            ..Default::default()
        }));
    }
    Ok(out)
}

/// トレイアイコンのツールチップを更新する (Windows の上限は 127 文字)
#[tauri::command]
pub fn set_tray_summary(app: AppHandle, text: String) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("sidegit-tray") {
        let t: String = text.chars().take(120).collect();
        tray.set_tooltip(Some(t)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 新しいリモートコミットの通知を表示する
#[tauri::command]
pub fn notify_new_commits(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}
