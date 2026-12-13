// Feature module: ctxmenu - ファイル行 / コミット行のコンテキストメニュー用コマンド
use crate::git::run_git;
use std::path::{Component, Path, PathBuf};

fn valid_rev(s: &str) -> Result<(), String> {
    if !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("不正なコミットハッシュです".into())
    }
}

fn valid_name(s: &str) -> Result<(), String> {
    let t = s.trim();
    if t.is_empty() || t.starts_with('-') {
        return Err("名前が不正です".into());
    }
    Ok(())
}

/// リポジトリ内の相対パスだけを受け付ける (絶対パス・ドライブ指定・".." は拒否)
fn abs_path(repo_path: &str, rel: &str) -> Result<PathBuf, String> {
    let normalized = rel.replace('/', "\\");
    if normalized.is_empty() || normalized.contains(':') {
        return Err("不正なパスです".into());
    }
    let ok = Path::new(&normalized)
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
    if !ok {
        return Err("不正なパスです".into());
    }
    Ok(PathBuf::from(repo_path).join(normalized))
}

#[tauri::command]
pub fn ctx_reveal_in_explorer(repo_path: String, file_path: String) -> Result<(), String> {
    let p = abs_path(&repo_path, &file_path)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 削除済みファイルなど存在しない場合は、存在する最も近い親フォルダを開く
        if !p.exists() {
            let mut dir = p.parent();
            while let Some(d) = dir {
                if d.is_dir() {
                    std::process::Command::new("explorer")
                        .arg(d)
                        .spawn()
                        .map_err(|e| e.to_string())?;
                    return Ok(());
                }
                dir = d.parent();
            }
            return Err("フォルダが見つかりません".into());
        }
        // explorer は /select,<path> を 1 引数として渡す必要がある
        std::process::Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", p.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = p;
    Ok(())
}

#[tauri::command]
pub fn ctx_open_default(repo_path: String, file_path: String) -> Result<(), String> {
    let p = abs_path(&repo_path, &file_path)?;
    if !p.exists() {
        return Err("ファイルが存在しません".into());
    }
    #[cfg(windows)]
    {
        // cmd /C start を経由すると %VAR% が展開されるため、explorer に直接渡して既定のアプリで開く
        std::process::Command::new("explorer")
            .arg(&p)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = p;
    Ok(())
}

/// リポジトリルートの .gitignore にパターンを追記する (重複なら false)
#[tauri::command]
pub fn ctx_add_to_gitignore(repo_path: String, pattern: String) -> Result<bool, String> {
    let pattern = pattern.trim().to_string();
    if pattern.is_empty() || pattern.contains('\n') || pattern.contains('\r') {
        return Err("パターンが不正です".into());
    }
    let path = PathBuf::from(&repo_path).join(".gitignore");
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    if existing.lines().any(|l| l.trim() == pattern) {
        return Ok(false);
    }
    let mut out = existing;
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(if out.contains("\r\n") { "\r\n" } else { "\n" });
    }
    out.push_str(&pattern);
    out.push_str(if out.contains("\r\n") { "\r\n" } else { "\n" });
    std::fs::write(&path, out).map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn ctx_checkout_detached(repo_path: String, hash: String) -> Result<(), String> {
    valid_rev(&hash)?;
    run_git(&repo_path, &["checkout", "--detach", &hash]).await.map(|_| ())
}

#[tauri::command]
pub async fn ctx_create_branch_at(repo_path: String, name: String, hash: String) -> Result<(), String> {
    valid_rev(&hash)?;
    valid_name(&name)?;
    run_git(&repo_path, &["checkout", "-b", name.trim(), &hash]).await.map(|_| ())
}

#[tauri::command]
pub async fn ctx_create_tag(
    repo_path: String,
    name: String,
    hash: String,
    message: Option<String>,
) -> Result<(), String> {
    valid_rev(&hash)?;
    valid_name(&name)?;
    match message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => run_git(&repo_path, &["tag", "-a", name.trim(), "-m", m, &hash]).await,
        None => run_git(&repo_path, &["tag", name.trim(), &hash]).await,
    }
    .map(|_| ())
}

async fn is_merge(repo_path: &str, hash: &str) -> bool {
    run_git(repo_path, &["rev-list", "--parents", "-n", "1", hash])
        .await
        .map(|o| o.split_whitespace().count() > 2)
        .unwrap_or(false)
}

async fn pick_or_revert(repo_path: &str, cmd: &str, head_ref: &str, hash: &str) -> Result<(), String> {
    valid_rev(hash)?;
    let mut args: Vec<&str> = vec![cmd];
    if cmd == "revert" {
        args.push("--no-edit");
    }
    if is_merge(repo_path, hash).await {
        args.extend(["-m", "1"]);
    }
    args.push(hash);
    match run_git(repo_path, &args).await {
        Ok(_) => Ok(()),
        Err(e) => {
            let in_progress = run_git(repo_path, &["rev-parse", "-q", "--verify", head_ref]).await.is_ok();
            if in_progress {
                Err(format!("CONFLICT:{e}"))
            } else {
                Err(e)
            }
        }
    }
}

#[tauri::command]
pub async fn ctx_cherry_pick(repo_path: String, hash: String) -> Result<(), String> {
    pick_or_revert(&repo_path, "cherry-pick", "CHERRY_PICK_HEAD", &hash).await
}

#[tauri::command]
pub async fn ctx_revert_commit(repo_path: String, hash: String) -> Result<(), String> {
    pick_or_revert(&repo_path, "revert", "REVERT_HEAD", &hash).await
}

/// kind: "cherry-pick" | "revert"
#[tauri::command]
pub async fn ctx_abort_op(repo_path: String, kind: String) -> Result<(), String> {
    if kind != "cherry-pick" && kind != "revert" {
        return Err("不正な操作です".into());
    }
    run_git(&repo_path, &[kind.as_str(), "--abort"]).await.map(|_| ())
}

/// mode: "soft" | "mixed" | "hard"
#[tauri::command]
pub async fn ctx_reset_to(repo_path: String, hash: String, mode: String) -> Result<(), String> {
    valid_rev(&hash)?;
    let flag = match mode.as_str() {
        "soft" => "--soft",
        "mixed" => "--mixed",
        "hard" => "--hard",
        _ => return Err("不正なリセットモードです".into()),
    };
    run_git(&repo_path, &["reset", flag, &hash]).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::abs_path;

    #[test]
    fn rejects_paths_outside_repo() {
        for bad in ["C:\\Windows\\notepad.exe", "C:foo", "\\\\server\\share\\x", "\\x", "/x", "a/../../x", ".."] {
            assert!(abs_path("C:\\repo", bad).is_err(), "{bad}");
        }
        assert!(abs_path("C:\\repo", "src/a b.txt").is_ok());
    }
}
