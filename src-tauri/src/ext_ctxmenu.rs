// Feature module: ctxmenu - ファイル行 / コミット行のコンテキストメニュー用コマンド
use crate::git::{abort_merge, repo_rel_path, run_git, run_git_no_editor, run_push, Progress};
use std::path::PathBuf;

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
    repo_rel_path(repo_path, rel)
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
    #[cfg(target_os = "macos")]
    {
        crate::mac_native::reveal_in_finder(&p)?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = if p.is_dir() {
            Some(p.as_path())
        } else {
            p.ancestors().skip(1).find(|d| d.is_dir())
        }
        .ok_or("フォルダが見つかりません")?;
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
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
    #[cfg(target_os = "macos")]
    {
        crate::mac_native::open_default(&p)?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&p)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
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
    let existing = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            return Err(".gitignore が UTF-8 ではないため自動追記できません。手動で編集してください".into());
        }
        Err(e) => return Err(format!(".gitignore の読み込みに失敗しました: {e}")),
    };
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

async fn resolve_remote(repo_path: &str, remote: Option<String>) -> Result<String, String> {
    if let Some(r) = remote.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        valid_name(r)?;
        return Ok(r.to_string());
    }
    let remotes = run_git(repo_path, &["remote"]).await.unwrap_or_default();
    let names: Vec<&str> = remotes.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if names.contains(&"origin") {
        Ok("origin".to_string())
    } else {
        names
            .first()
            .map(|s| (*s).to_string())
            .ok_or_else(|| "リモートが設定されていません".to_string())
    }
}

#[tauri::command]
pub async fn ctx_delete_tag(repo_path: String, name: String) -> Result<(), String> {
    valid_name(&name)?;
    run_git(&repo_path, &["tag", "-d", name.trim()]).await.map(|_| ())
}

/// 指定したローカルタグをリモートへ Push する (同名ブランチと区別するため refs/tags/ を明示)
#[tauri::command]
pub async fn ctx_push_tag(
    repo_path: String,
    name: String,
    remote: Option<String>,
    progress: Progress,
) -> Result<String, String> {
    valid_name(&name)?;
    let remote = resolve_remote(&repo_path, remote).await?;
    let refspec = format!("refs/tags/{}", name.trim());
    run_push(&repo_path, &[&remote, &refspec], progress).await
}

/// リモートのタグを削除する (同名ブランチを誤って消さないよう refs/tags/ を明示)
#[tauri::command]
pub async fn ctx_delete_remote_tag(
    repo_path: String,
    name: String,
    remote: Option<String>,
) -> Result<String, String> {
    valid_name(&name)?;
    let remote = resolve_remote(&repo_path, remote).await?;
    let refspec = format!("refs/tags/{}", name.trim());
    run_git(&repo_path, &["push", &remote, "--delete", &refspec]).await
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

/// kind: "merge" | "rebase" | "cherry-pick" | "revert"
#[tauri::command]
pub async fn ctx_abort_op(repo_path: String, kind: String) -> Result<(), String> {
    match kind.as_str() {
        "merge" => abort_merge(&repo_path).await.map(|_| ()),
        "rebase" => run_git(&repo_path, &["rebase", "--abort"]).await.map(|_| ()),
        "cherry-pick" | "revert" => run_git(&repo_path, &[kind.as_str(), "--abort"]).await.map(|_| ()),
        _ => Err("不正な操作です".into()),
    }
}

async fn format_op_error(repo_path: &str, err: String) -> String {
    let unmerged = run_git(repo_path, &["diff", "--name-only", "--diff-filter=U"])
        .await
        .unwrap_or_default();
    let files: Vec<&str> = unmerged.lines().filter(|l| !l.trim().is_empty()).take(10).collect();
    if files.is_empty() {
        err
    } else {
        format!("CONFLICT:{}", files.join("\n"))
    }
}

/// 競合解消後に中断中の操作を続行する。
/// kind: "merge" | "rebase" | "cherry-pick" | "revert"
#[tauri::command]
pub async fn ctx_continue_op(repo_path: String, kind: String) -> Result<String, String> {
    if !matches!(kind.as_str(), "merge" | "rebase" | "cherry-pick" | "revert") {
        return Err("不正な操作です".into());
    }
    let unmerged = run_git(&repo_path, &["diff", "--name-only", "--diff-filter=U"])
        .await
        .unwrap_or_default();
    if !unmerged.trim().is_empty() {
        return Err("未解消の競合ファイルが残っています。すべて解消してステージしてから続行してください".into());
    }
    match run_git_no_editor(&repo_path, &[kind.as_str(), "--continue"]).await {
        Ok(o) => Ok(o),
        Err(e) => Err(format_op_error(&repo_path, e).await),
    }
}

/// 現在のコミットをスキップして次のコミットへ進む。
/// kind: "rebase" | "cherry-pick" | "revert"
#[tauri::command]
pub async fn ctx_skip_op(repo_path: String, kind: String) -> Result<String, String> {
    if !matches!(kind.as_str(), "rebase" | "cherry-pick" | "revert") {
        return Err("この操作ではスキップできません".into());
    }
    match run_git_no_editor(&repo_path, &[kind.as_str(), "--skip"]).await {
        Ok(o) => Ok(o),
        Err(e) => Err(format_op_error(&repo_path, e).await),
    }
}

/// 競合ファイルを ours または theirs 側で解決し、ステージする。
/// 片側で削除されている modify/delete 競合の場合は削除を採用 (`git rm -f`) する。
#[tauri::command]
pub async fn ctx_resolve_conflict(repo_path: String, file_path: String, side: String) -> Result<(), String> {
    let target_stage = match side.as_str() {
        "ours" => "2",
        "theirs" => "3",
        _ => return Err("解決方法の指定が不正です".into()),
    };
    let _ = abs_path(&repo_path, &file_path)?;
    let ls = run_git(&repo_path, &["ls-files", "-u", "--", &file_path]).await?;
    let stages: Vec<&str> = ls
        .lines()
        .filter_map(|line| line.split_whitespace().nth(2))
        .collect();
    if stages.is_empty() {
        return Err("このファイルは競合状態ではありません".into());
    }
    if stages.contains(&target_stage) {
        let flag = if side == "ours" { "--ours" } else { "--theirs" };
        run_git(&repo_path, &["checkout", flag, "--", &file_path]).await?;
        run_git(&repo_path, &["add", "--", &file_path]).await?;
    } else {
        run_git(&repo_path, &["rm", "-f", "--", &file_path]).await?;
    }
    Ok(())
}

/// 指定したコミット時点の特定ファイルを作業ツリーとインデックスへ復元する (`git checkout <hash> -- <path>`)
#[tauri::command]
pub async fn ctx_restore_file_at(repo_path: String, hash: String, file_path: String) -> Result<(), String> {
    valid_rev(&hash)?;
    let _ = abs_path(&repo_path, &file_path)?;
    let spec = format!("{hash}:{file_path}");
    if run_git(&repo_path, &["cat-file", "-e", &spec]).await.is_err() {
        return Err("このコミットには対象ファイルが存在しません (削除されたコミットの可能性があります)".into());
    }
    run_git(&repo_path, &["checkout", &hash, "--", &file_path]).await.map(|_| ())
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
    use super::{abs_path, ctx_add_to_gitignore};

    #[test]
    fn rejects_paths_outside_repo() {
        for bad in ["C:\\Windows\\notepad.exe", "C:foo", "\\\\server\\share\\x", "\\x", "/x", "a/../../x", ".."] {
            assert!(abs_path("C:\\repo", bad).is_err(), "{bad}");
        }
        assert!(abs_path("C:\\repo", "src/a b.txt").is_ok());
    }

    #[test]
    fn add_to_gitignore_creates_and_deduplicates() {
        let dir = std::env::temp_dir().join(format!("sidegit_gitignore_new_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = dir.to_string_lossy().into_owned();
        assert_eq!(ctx_add_to_gitignore(repo.clone(), "*.log".into()).unwrap(), true);
        assert_eq!(ctx_add_to_gitignore(repo, "*.log".into()).unwrap(), false);
        assert_eq!(std::fs::read_to_string(dir.join(".gitignore")).unwrap(), "*.log\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn add_to_gitignore_preserves_non_utf8_file() {
        let dir = std::env::temp_dir().join(format!("sidegit_gitignore_nonutf8_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let raw = b"\x82\xa0\r\n*.tmp\r\n";
        let path = dir.join(".gitignore");
        std::fs::write(&path, raw).unwrap();
        let res = ctx_add_to_gitignore(dir.to_string_lossy().into_owned(), "*.log".into());
        assert!(res.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), raw);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
