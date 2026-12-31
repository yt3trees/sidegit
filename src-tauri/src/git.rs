use serde::Serialize;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchItem {
    pub name: String,
    pub is_current: bool,
    pub is_remote: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orig_path: Option<String>,
    pub name: String,
    pub dir: String,
    pub status: String,
    pub index_status: String,
    pub work_status: String,
    pub staged: bool,
    pub unstaged: bool,
    /// マージ等の競合が未解消 (porcelain v2 の "u" 行)。work_status は "!" になる
    pub conflicted: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatus {
    pub repo_path: String,
    pub repo_name: String,
    pub branch: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changes: Vec<FileChange>,
    /// 進行中の操作: "merge" | "cherry-pick" | "revert" (なければ None)
    pub operation: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefBadge {
    pub label: String,
    pub kind: String, // "head" | "local" | "remote" | "tag"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitItem {
    pub hash: String,
    pub short_hash: String,
    pub parents: Vec<String>,
    pub refs: Vec<RefBadge>,
    pub subject: String,
    pub author: String,
    pub date: String,
    pub timestamp: i64,
    pub lane: usize,
    pub parent_lanes: Vec<usize>,
    pub active_lanes: Vec<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub email: String,
    pub date: String,
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    pub path: String,
    pub name: String,
    pub dir: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: String, // "ctx" | "add" | "del"
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub header: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageDiff {
    pub before: Option<String>,
    pub after: Option<String>,
    pub before_bytes: Option<u64>,
    pub after_bytes: Option<u64>,
    pub too_large: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffResult {
    pub title: String,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    pub hunks: Vec<DiffHunk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_diff: Option<ImageDiff>,
}

/// パス (pathspec) はワイルドカードとして解釈せず、名前どおりに一致させる。
/// "[x]y.txt" を "xy.txt" にも一致させてしまい、別のファイルを削除・ステージするのを防ぐ
pub(crate) async fn run_git(repo_path: &str, args: &[&str]) -> Result<String, String> {
    run_git_inner(repo_path, args, false, true).await
}

/// エディタ起動を抑止して git コマンドを実行する (`--continue` / `--skip` 用)。
/// Git は `GIT_EDITOR` を `core.editor` より優先するため、環境変数も上書きする。
pub(crate) async fn run_git_no_editor(repo_path: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = git_command(repo_path, args, true, true);
    cmd.env("GIT_EDITOR", "true");
    cmd.env("EDITOR", "true");
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("git コマンドの実行に失敗しました: {e}"))?;
    git_result(output)
}

pub(crate) async fn run_push(repo_path: &str, extra: &[&str], progress: Progress) -> Result<String, String> {
    let mut args = vec!["push", "--progress"];
    args.extend_from_slice(extra);
    run_transfer(repo_path, &args, progress).await
}

/// pathspec のワイルドカード (*.rs など) を有効にして実行する。ユーザーが入力したパターン用 (履歴検索)
pub(crate) async fn run_git_glob(repo_path: &str, args: &[&str]) -> Result<String, String> {
    run_git_inner(repo_path, args, false, false).await
}

/// 終了コードで結果を分けたい git コマンド用 (merge-tree など、失敗時も標準出力に意味がある)。
/// 戻り値は (成功したか, 終了コード, 標準出力, 標準エラー)
pub(crate) async fn run_git_output(repo_path: &str, args: &[&str]) -> Result<(bool, i32, String, String), String> {
    let mut cmd = Command::new("git");
    cmd.kill_on_drop(true);
    cmd.arg("-c")
        .arg("core.quotepath=false")
        .arg("-c")
        .arg("color.ui=false")
        .args(args)
        .current_dir(repo_path);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("git コマンドの実行に失敗しました: {e}"))?;
    Ok((
        output.status.success(),
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).to_string(),
        String::from_utf8_lossy(&output.stderr).trim().to_string(),
    ))
}

pub(crate) fn git_command(repo_path: &str, args: &[&str], no_prompt: bool, literal_paths: bool) -> Command {
    let mut cmd = Command::new("git");
    if no_prompt {
        cmd.env("GIT_TERMINAL_PROMPT", "0");
    }
    if literal_paths {
        cmd.arg("--literal-pathspecs");
    }
    cmd.kill_on_drop(true);
    cmd.arg("-c")
        .arg("core.quotepath=false")
        .arg("-c")
        .arg("color.ui=false")
        .args(args)
        .current_dir(repo_path);

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd
}

async fn run_git_inner(repo_path: &str, args: &[&str], no_prompt: bool, literal_paths: bool) -> Result<String, String> {
    let output = git_command(repo_path, args, no_prompt, literal_paths)
        .output()
        .await
        .map_err(|e| format!("git コマンドの実行に失敗しました: {e}"))?;

    git_result(output)
}

fn git_result(output: std::process::Output) -> Result<String, String> {
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Err(if !stderr.is_empty() { stderr } else { stdout })
    }
}

fn split_path_parts(rel_path: &str) -> (String, String) {
    #[cfg(windows)]
    {
        let normalized = rel_path.replace('/', "\\");
        match normalized.rsplit_once('\\') {
            Some((dir, name)) => (name.to_string(), dir.to_string()),
            None => (normalized, String::new()),
        }
    }
    #[cfg(not(windows))]
    {
        match rel_path.rsplit_once('/') {
            Some((dir, name)) => (name.to_string(), dir.to_string()),
            None => (rel_path.to_string(), String::new()),
        }
    }
}

/// ブランチ名・ハッシュ・ref 名として受け付けられる文字列か (オプションと解釈される "-" 始まりや空白・改行を拒否)
pub(crate) fn valid_rev(s: &str) -> Result<&str, String> {
    let t = s.trim();
    if t.is_empty()
        || t.starts_with('-')
        || t.chars().any(|c| c.is_whitespace() || c.is_control())
        || t.contains("..")
    {
        return Err(format!("ブランチ名またはコミットが不正です: {s}"));
    }
    Ok(t)
}

/// リポジトリ内の相対パスだけを受け付ける (絶対パス・ドライブ指定・".." は拒否)
pub(crate) fn repo_rel_path(repo_path: &str, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty()
        || rel.contains(':')
        || rel.contains('\0')
        || rel.starts_with('/')
        || rel.starts_with('\\')
    {
        return Err("不正なパスです".into());
    }
    if Path::new(rel)
        .components()
        .any(|c| matches!(c, Component::Prefix(_) | Component::RootDir | Component::ParentDir))
    {
        return Err("不正なパスです".into());
    }
    let mut out = PathBuf::from(repo_path);
    let mut has_segment = false;
    for seg in rel.split(['/', '\\']) {
        if seg == ".." {
            return Err("不正なパスです".into());
        }
        if seg.is_empty() || seg == "." {
            continue;
        }
        out.push(seg);
        has_segment = true;
    }
    if !has_segment {
        return Err("不正なパスです".into());
    }
    Ok(out)
}

pub async fn get_repo_status(repo_path: &str) -> Result<RepoStatus, String> {
    // --no-optional-locks: status が .git/index を書き換えないようにする。書き換えると監視イベントになり、
    // 再読み込み → status → 書き換え … と更新が止まらなくなる (他の git 操作とのロック競合も避けられる)
    let out = run_git(repo_path, &["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-uall"]).await?;

    let mut branch = String::from("HEAD");
    let mut upstream: Option<String> = None;
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut changes = Vec::new();

    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            branch = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("# branch.upstream ") {
            upstream = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for part in rest.split_whitespace() {
                if let Some(a) = part.strip_prefix('+') {
                    ahead = a.parse().unwrap_or(0);
                } else if let Some(b) = part.strip_prefix('-') {
                    behind = b.parse().unwrap_or(0);
                }
            }
        } else if let Some(rest) = line.strip_prefix("? ") {
            // 区切りの空白は除去済み。ファイル名の先頭空白を消すと別ファイルを操作してしまう。
            let path = rest.to_string();
            let (name, dir) = split_path_parts(&path);
            changes.push(FileChange {
                path,
                orig_path: None,
                name,
                dir,
                status: "U".to_string(),
                index_status: ".".to_string(),
                work_status: "U".to_string(),
                staged: false,
                unstaged: true,
                conflicted: false,
            });
        } else if let Some(rest) = line.strip_prefix("u ") {
            // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            let parts: Vec<&str> = rest.splitn(10, ' ').collect();
            if parts.len() == 10 {
                let path = parts[9].to_string();
                let (name, dir) = split_path_parts(&path);
                changes.push(FileChange {
                    path,
                    orig_path: None,
                    name,
                    dir,
                    status: "!".to_string(),
                    index_status: ".".to_string(),
                    work_status: "!".to_string(),
                    staged: false,
                    unstaged: true,
                    conflicted: true,
                });
            }
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            let parts: Vec<&str> = line.splitn(if line.starts_with("2 ") { 10 } else { 9 }, ' ').collect();
            if parts.len() >= 9 {
                let xy = parts[1];
                let mut xy_chars = xy.chars();
                let x = xy_chars.next().unwrap_or('.');
                let y = xy_chars.next().unwrap_or('.');
                let (raw_path, orig_path) = if line.starts_with("2 ") && parts.len() >= 10 {
                    match parts[9].split_once('\t') {
                        Some((p, orig)) => (p, if x == 'R' { Some(orig.to_string()) } else { None }),
                        None => (parts[9], None),
                    }
                } else {
                    (parts[8], None)
                };
                let path = raw_path.to_string();
                let (name, dir) = split_path_parts(&path);
                let staged = x != '.';
                let unstaged = y != '.';
                let status_char = if y != '.' { y } else { x };
                changes.push(FileChange {
                    path,
                    orig_path,
                    name,
                    dir,
                    status: status_char.to_string(),
                    index_status: x.to_string(),
                    work_status: y.to_string(),
                    staged,
                    unstaged,
                    conflicted: false,
                });
            }
        }
    }

    let repo_name = Path::new(repo_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Repository")
        .to_string();

    let operation = detect_operation(repo_path).await;

    Ok(RepoStatus {
        repo_path: repo_path.to_string(),
        repo_name,
        branch,
        upstream,
        ahead,
        behind,
        changes,
        operation,
    })
}

/// マージ / リベース / cherry-pick / revert の途中かを .git 内のファイル/ディレクトリで判定する (worktree にも対応)
async fn detect_operation(repo_path: &str) -> Option<String> {
    let git_dir = run_git(repo_path, &["rev-parse", "--absolute-git-dir"]).await.ok()?;
    let git_dir = Path::new(git_dir.trim());
    if git_dir.join("rebase-merge").is_dir() || git_dir.join("rebase-apply").is_dir() {
        return Some("rebase".to_string());
    }
    [("MERGE_HEAD", "merge"), ("CHERRY_PICK_HEAD", "cherry-pick"), ("REVERT_HEAD", "revert")]
        .iter()
        .find(|(f, _)| git_dir.join(f).is_file())
        .map(|(_, op)| op.to_string())
}

/// マージを中止する。
/// `git merge --abort` が失敗した場合、MERGE_HEAD 不在かつ SQUASH_MSG 存在 (--squash マージ中断時) に限り
/// `git reset --merge` へフォールバックする。マージ非進行時や一時エラーでステージ済み変更を消さないため。
pub(crate) async fn abort_merge(repo_path: &str) -> Result<String, String> {
    match run_git(repo_path, &["merge", "--abort"]).await {
        Ok(o) => Ok(o),
        Err(err) => {
            if let Ok(git_dir) = run_git(repo_path, &["rev-parse", "--absolute-git-dir"]).await {
                let dir = Path::new(git_dir.trim());
                if !dir.join("MERGE_HEAD").is_file() && dir.join("SQUASH_MSG").is_file() {
                    return run_git(repo_path, &["reset", "--merge"]).await;
                }
            }
            Err(err)
        }
    }
}

pub async fn stage_file(repo_path: &str, file_path: &str) -> Result<(), String> {
    run_git(repo_path, &["add", "--", file_path]).await?;
    Ok(())
}

pub async fn stage_files(repo_path: &str, file_paths: &[String]) -> Result<(), String> {
    if file_paths.is_empty() {
        return Ok(());
    }
    for chunk in file_paths.chunks(100) {
        let mut args = Vec::with_capacity(2 + chunk.len());
        args.push("add");
        args.push("--");
        args.extend(chunk.iter().map(|s| s.as_str()));
        run_git(repo_path, &args).await?;
    }
    Ok(())
}

async fn has_head(repo_path: &str) -> bool {
    run_git(repo_path, &["rev-parse", "--verify", "--quiet", "HEAD"]).await.is_ok()
}

pub async fn unstage_file(repo_path: &str, file_path: &str) -> Result<(), String> {
    if has_head(repo_path).await {
        run_git(repo_path, &["restore", "--staged", "--", file_path]).await?;
    } else {
        // 初回コミット前 (HEAD が無いリポジトリ) はインデックスから外すしかない
        run_git(repo_path, &["rm", "--cached", "--", file_path]).await?;
    }
    Ok(())
}

/// リネーム元のパスがある場合は元・先の両方をステージから外し、元ファイルの削除がインデックスに残るのを防ぐ
pub async fn unstage_file_with_orig(
    repo_path: &str,
    file_path: &str,
    orig_path: Option<&str>,
) -> Result<(), String> {
    match orig_path.filter(|o| !o.is_empty() && *o != file_path) {
        Some(orig) => unstage_files(repo_path, &[file_path.to_string(), orig.to_string()]).await,
        None => unstage_file(repo_path, file_path).await,
    }
}

pub async fn unstage_files(repo_path: &str, file_paths: &[String]) -> Result<(), String> {
    if file_paths.is_empty() {
        return Ok(());
    }
    let head = has_head(repo_path).await;
    for chunk in file_paths.chunks(100) {
        let mut args: Vec<&str> = if head {
            vec!["restore", "--staged", "--"]
        } else {
            vec!["rm", "--cached", "--"]
        };
        args.extend(chunk.iter().map(|s| s.as_str()));
        run_git(repo_path, &args).await?;
    }
    Ok(())
}

pub async fn stage_all(repo_path: &str) -> Result<(), String> {
    run_git(repo_path, &["add", "-A"]).await?;
    Ok(())
}

pub async fn unstage_all(repo_path: &str) -> Result<(), String> {
    if has_head(repo_path).await {
        run_git(repo_path, &["reset", "-q", "HEAD"]).await?;
    } else {
        run_git(repo_path, &["rm", "-r", "-q", "--cached", "."]).await?;
    }
    Ok(())
}

pub async fn discard_file(repo_path: &str, file_path: &str, is_untracked: bool) -> Result<(), String> {
    let full = repo_rel_path(repo_path, file_path)?;
    if is_untracked {
        run_git(repo_path, &["clean", "-fd", "--", file_path]).await?;
        // git clean は入れ子のリポジトリ / worktree を消さずに成功を返すので、残っていればエラーにする
        if full.exists() {
            return Err(if full.is_dir() && full.join(".git").exists() {
                "入れ子の Git リポジトリ (または worktree) は削除できません。必要ならエクスプローラーから削除してください".to_string()
            } else {
                "ファイルを削除できませんでした".to_string()
            });
        }
    } else {
        run_git(repo_path, &["checkout", "--", file_path]).await?;
    }
    Ok(())
}

pub async fn commit_changes(repo_path: &str, message: &str, amend: bool) -> Result<String, String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err("コミットメッセージを入力してください".to_string());
    }
    if amend {
        run_git(repo_path, &["commit", "--amend", "-m", trimmed]).await
    } else {
        run_git(repo_path, &["commit", "-m", trimmed]).await
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum TransferEvent {
    Ready { id: u32 },
    Unavailable { reason: String },
    Line(String),
}

pub type Progress = tauri::ipc::Channel<TransferEvent>;

// Git rewrites progress lines with CR, including when stderr is piped.
async fn read_progress(
    mut stream: impl tokio::io::AsyncRead + Unpin,
    mut report: impl FnMut(String),
) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut buf = [0; 4096];
    let mut line = Vec::new();
    let mut errors = Vec::new();
    loop {
        let n = stream.read(&mut buf).await?;
        if n == 0 {
            if !line.is_empty() {
                if !line.ends_with(b"\r") {
                    report(String::from_utf8_lossy(&line).trim().to_owned());
                }
                errors.extend(line);
            }
            return Ok(errors);
        }
        for &byte in &buf[..n] {
            let cr = line.ends_with(b"\r");
            if cr && byte != b'\n' {
                line.clear();
            }
            if matches!(byte, b'\r' | b'\n') && !cr && !line.is_empty() {
                report(String::from_utf8_lossy(&line).trim().to_owned());
            }
            line.push(byte);
            if byte == b'\n' {
                errors.append(&mut line);
            }
        }
    }
}

async fn run_transfer(repo_path: &str, args: &[&str], progress: Progress) -> Result<String, String> {
    use std::process::Stdio;
    let mut cmd = git_command(repo_path, args, true, true);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::transfer_job::configure_command(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("git コマンドの実行に失敗しました: {e}"))?;
    let _job = match crate::transfer_job::Job::attach(&child) {
        Ok(job) => {
            let _ = progress.send(TransferEvent::Ready { id: job.0 });
            Some(job)
        }
        Err(err) => {
            let _ = progress.send(TransferEvent::Unavailable { reason: err.to_string() });
            None
        }
    };
    let stderr = child.stderr.take().unwrap();
    let reader = tokio::spawn(read_progress(stderr, move |line| {
        let _ = progress.send(TransferEvent::Line(line));
    }));
    let mut output = child.wait_with_output().await.map_err(|e| e.to_string())?;
    output.stderr = reader.await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    let cancelled = _job.as_ref().is_some_and(|j| crate::transfer_job::was_cancelled(j.0));
    #[cfg(windows)]
    let cancelled = cancelled || output.status.code() == Some(crate::transfer_job::CANCELLED as i32);
    if cancelled {
        return Err("TRANSFER_CANCELLED".into());
    }
    git_result(output)
}

pub async fn fetch_repo(repo_path: &str, progress: Progress) -> Result<String, String> {
    run_transfer(repo_path, &["fetch", "--prune", "--progress"], progress).await
}

pub async fn stash_push(repo_path: &str) -> Result<String, String> {
    // 手動退避と同様、Git 内部の未追跡ファイル処理に --literal-pathspecs を渡さない。
    run_git_glob(repo_path, &["stash", "push", "--include-untracked", "-m", "SideGit: ブランチ切り替え前の退避"]).await
}

pub async fn get_commit_detail(repo_path: &str, hash: &str) -> Result<CommitDetail, String> {
    let hash = valid_rev(hash)?;
    let out = run_git(
        repo_path,
        &[
            "show",
            "-s",
            "--date=format:%Y-%m-%d %H:%M",
            "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%ad%x1f%s%x1f%b",
            hash,
        ],
    )
    .await?;
    let fields: Vec<&str> = out.splitn(7, '\x1f').collect();
    if fields.len() < 7 {
        return Err("コミット情報を読み取れませんでした".to_string());
    }
    Ok(CommitDetail {
        hash: fields[0].trim().to_string(),
        short_hash: fields[1].to_string(),
        author: fields[2].to_string(),
        email: fields[3].to_string(),
        date: fields[4].to_string(),
        subject: fields[5].to_string(),
        body: fields[6].trim().to_string(),
    })
}

pub async fn push_repo(repo_path: &str) -> Result<String, String> {
    run_push(repo_path, &[], Progress::new(|_| Ok(()))).await
}

pub async fn pull_repo(repo_path: &str, progress: Progress, mode: Option<&str>) -> Result<String, String> {
    let args: &[&str] = match mode.unwrap_or("default") {
        "" | "default" => &["pull", "--progress"],
        "rebase" => &["pull", "--rebase", "--progress"],
        "ff-only" => &["pull", "--ff-only", "--progress"],
        _ => return Err("不正な Pull 方式です".to_string()),
    };
    run_transfer(repo_path, args, progress).await
}

pub async fn list_branches(repo_path: &str) -> Result<Vec<BranchItem>, String> {
    let local_out = run_git(repo_path, &["branch", "--format=%(HEAD)%x1f%(refname:short)"]).await?;
    let remote_out = run_git(repo_path, &["branch", "-r", "--format=%(refname:short)"]).await?;

    let mut branches = Vec::new();
    let mut local_names = std::collections::HashSet::new();

    for line in local_out.lines() {
        let mut parts = line.split('\x1f');
        let head = parts.next().unwrap_or("").trim();
        let name = parts.next().unwrap_or("").trim().to_string();
        if name.is_empty() {
            continue;
        }
        local_names.insert(name.clone());
        branches.push(BranchItem {
            name,
            is_current: head == "*",
            is_remote: false,
        });
    }

    for line in remote_out.lines() {
        let name = line.trim().to_string();
        if name.is_empty() || name.ends_with("/HEAD") || !name.contains('/') {
            continue;
        }
        // すでに同名ローカルブランチがあるリモートは重複表示を抑える
        let short = name.split_once('/').map(|(_, rest)| rest).unwrap_or(&name);
        if local_names.contains(short) {
            continue;
        }
        branches.push(BranchItem {
            name,
            is_current: false,
            is_remote: true,
        });
    }

    Ok(branches)
}

pub async fn checkout_branch(
    repo_path: &str,
    branch_name: &str,
    is_remote: bool,
) -> Result<String, String> {
    let branch_name = valid_rev(branch_name)?;
    if is_remote {
        run_git(repo_path, &["checkout", "--track", branch_name]).await
    } else {
        run_git(repo_path, &["checkout", branch_name]).await
    }
}

pub async fn create_branch(repo_path: &str, new_branch_name: &str) -> Result<String, String> {
    let trimmed = new_branch_name.trim();
    if trimmed.is_empty() {
        return Err("ブランチ名を入力してください".to_string());
    }
    let trimmed = valid_rev(trimmed)?;
    run_git(repo_path, &["checkout", "-b", trimmed]).await
}

/// コミットごとのブランチ名・タグ名を返す。
/// git log の %D は refs/copilot/ なども含む全 ref を読み込むため、ref が数千あると数秒かかる。
/// 表示する ref だけを for-each-ref で取得する
async fn ref_badges(repo_path: &str) -> Result<HashMap<String, Vec<RefBadge>>, String> {
    let refs = run_git(
        repo_path,
        &["for-each-ref", "--format=%(HEAD)%1f%(objectname)%1f%(*objectname)%1f%(refname)", "refs/heads", "refs/tags", "refs/remotes"],
    )
    .await?;

    let mut map: HashMap<String, Vec<RefBadge>> = HashMap::new();
    let mut on_branch = false;
    for line in refs.lines() {
        let fields: Vec<&str> = line.split('\x1f').collect();
        let [mark, object, peeled, name] = fields[..] else {
            continue;
        };
        let (label, kind) = if let Some(n) = name.strip_prefix("refs/heads/") {
            (n.to_string(), if mark == "*" { "head" } else { "local" })
        } else if let Some(n) = name.strip_prefix("refs/tags/") {
            (n.to_string(), "tag")
        } else if let Some(n) = name.strip_prefix("refs/remotes/").filter(|n| !n.ends_with("/HEAD")) {
            (n.to_string(), "remote")
        } else {
            continue;
        };
        on_branch |= kind == "head";
        // 注釈付きタグはタグオブジェクトではなく、指しているコミットに付ける
        let hash = if peeled.is_empty() { object } else { peeled };
        let badges = map.entry(hash.to_string()).or_default();
        let badge = RefBadge { label, kind: kind.to_string() };
        if kind == "head" {
            badges.insert(0, badge);
        } else {
            badges.push(badge);
        }
    }
    // detached HEAD (コミットがまだ無いリポジトリでは HEAD を解決できない)
    if !on_branch {
        if let Ok(hash) = run_git(repo_path, &["rev-parse", "--verify", "-q", "HEAD"]).await {
            map.entry(hash.trim().to_string())
                .or_default()
                .insert(0, RefBadge { label: "HEAD".to_string(), kind: "head".to_string() });
        }
    }
    Ok(map)
}

pub async fn get_commit_log(repo_path: &str, limit: usize) -> Result<Vec<CommitItem>, String> {
    let limit_str = limit.to_string();
    let format = "%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%ar%x1f%at";
    let out = run_git(
        repo_path,
        // --all は refs/copilot/ 等の非ブランチ ref まで拾うため、表示対象を明示する
        &["log", "-n", &limit_str, "--branches", "--remotes", "--tags", "HEAD", "--topo-order", &format!("--format={format}")],
    )
    .await;
    // コミットがまだ無いリポジトリは HEAD が解決できず失敗する。これは「履歴なし」として扱い、
    // それ以外の失敗は握りつぶさず UI に返す (空表示と区別できなくなるため)
    let out = match out {
        Ok(s) => s,
        Err(e)
            if e.contains("does not have any commits")
                || e.contains("bad default revision")
                || e.contains("unknown revision")
                || e.contains("ambiguous argument 'HEAD'") =>
        {
            String::new()
        }
        Err(e) => return Err(e),
    };

    let mut ref_map = ref_badges(repo_path).await?;
    let mut commits = Vec::new();
    // 簡易レーン割り当て (SVG グラフ描画用)
    let mut lanes: Vec<Option<String>> = Vec::new();
    let mut hash_to_lane: HashMap<String, usize> = HashMap::new();

    for line in out.lines() {
        let fields: Vec<&str> = line.split('\x1f').collect();
        if fields.len() < 7 {
            continue;
        }
        let hash = fields[0].to_string();
        let short_hash = fields[1].to_string();
        let parents: Vec<String> = fields[2]
            .split_whitespace()
            .map(|s| s.to_string())
            .collect();
        let refs = ref_map.remove(&hash).unwrap_or_default();
        let subject = fields[3].to_string();
        let author = fields[4].to_string();
        let date = fields[5].to_string();
        let timestamp: i64 = fields[6].trim().parse().unwrap_or(0);

        let lane = if let Some(idx) = lanes.iter().position(|slot| slot.as_deref() == Some(hash.as_str())) {
            idx
        } else if let Some(empty_idx) = lanes.iter().position(|slot| slot.is_none()) {
            lanes[empty_idx] = Some(hash.clone());
            empty_idx
        } else {
            lanes.push(Some(hash.clone()));
            lanes.len() - 1
        };

        hash_to_lane.insert(hash.clone(), lane);

        // 同じハッシュを指している重複レーンを閉じる
        for (i, slot) in lanes.iter_mut().enumerate() {
            if i != lane && slot.as_deref() == Some(hash.as_str()) {
                *slot = None;
            }
        }

        let active_lanes: Vec<usize> = lanes
            .iter()
            .enumerate()
            .filter_map(|(i, s)| if s.is_some() { Some(i) } else { None })
            .collect();

        let mut parent_lanes = Vec::new();
        if parents.is_empty() {
            lanes[lane] = None;
        } else {
            for (p_idx, parent) in parents.iter().enumerate() {
                if p_idx == 0 {
                    if let Some(existing) = lanes.iter().position(|slot| slot.as_deref() == Some(parent.as_str())) {
                        lanes[lane] = None;
                        parent_lanes.push(existing);
                    } else {
                        lanes[lane] = Some(parent.clone());
                        parent_lanes.push(lane);
                    }
                } else if let Some(existing) = lanes.iter().position(|slot| slot.as_deref() == Some(parent.as_str())) {
                    parent_lanes.push(existing);
                } else if let Some(empty_idx) = lanes.iter().position(|slot| slot.is_none()) {
                    lanes[empty_idx] = Some(parent.clone());
                    parent_lanes.push(empty_idx);
                } else {
                    lanes.push(Some(parent.clone()));
                    parent_lanes.push(lanes.len() - 1);
                }
            }
        }

        commits.push(CommitItem {
            hash,
            short_hash,
            parents,
            refs,
            subject,
            author,
            date,
            timestamp,
            lane,
            parent_lanes,
            active_lanes,
        });
    }

    Ok(commits)
}

pub async fn get_commit_files(repo_path: &str, hash: &str) -> Result<Vec<CommitFile>, String> {
    let hash = valid_rev(hash)?;
    let out = run_git(
        repo_path,
        &["show", "-m", "--first-parent", "--name-status", "--format=", hash],
    )
    .await?;

    let mut files = Vec::new();
    for line in out.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.split('\t').collect();
        if parts.len() >= 2 {
            let status_code = parts[0].chars().next().unwrap_or('M').to_string();
            let path = if parts.len() >= 3 { parts[2] } else { parts[1] }.to_string();
            let (name, dir) = split_path_parts(&path);
            files.push(CommitFile {
                path,
                name,
                dir,
                status: status_code,
            });
        }
    }
    Ok(files)
}

pub(crate) fn parse_unified_diff(title: String, raw_diff: &str) -> DiffResult {
    let mut additions = 0u32;
    let mut deletions = 0u32;
    let mut is_binary = false;
    let mut hunks: Vec<DiffHunk> = Vec::new();
    let mut current_hunk: Option<DiffHunk> = None;
    let mut old_ln = 0u32;
    let mut new_ln = 0u32;
    let mut combined_prefix = 0usize;

    for line in raw_diff.lines() {
        if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
            is_binary = true;
            continue;
        }
        if line.starts_with("@@@") {
            // 競合中のファイルなどの結合差分 (diff --cc): "@@@ -a,b -c,d +e,f @@@"。
            // 各行の先頭には親の数だけ記号が付く
            if let Some(h) = current_hunk.take() {
                hunks.push(h);
            }
            let ats = line.chars().take_while(|&c| c == '@').count();
            combined_prefix = ats.saturating_sub(1).max(1);
            new_ln = line
                .split_whitespace()
                .find(|p| p.starts_with('+'))
                .and_then(|p| p.trim_start_matches('+').split(',').next())
                .and_then(|n| n.parse().ok())
                .unwrap_or(1);
            current_hunk = Some(DiffHunk {
                header: line.to_string(),
                lines: Vec::new(),
            });
            continue;
        }
        if line.starts_with("@@ ") {
            combined_prefix = 0;
            if let Some(h) = current_hunk.take() {
                hunks.push(h);
            }
            // @@ -old_start,old_count +new_start,new_count @@
            let header_parts: Vec<&str> = line.split_whitespace().collect();
            if header_parts.len() >= 3 {
                old_ln = header_parts[1]
                    .trim_start_matches('-')
                    .split(',')
                    .next()
                    .and_then(|n| n.parse().ok())
                    .unwrap_or(1);
                new_ln = header_parts[2]
                    .trim_start_matches('+')
                    .split(',')
                    .next()
                    .and_then(|n| n.parse().ok())
                    .unwrap_or(1);
            }
            current_hunk = Some(DiffHunk {
                header: line.to_string(),
                lines: Vec::new(),
            });
            continue;
        }

        if combined_prefix > 0 {
            if let Some(hunk) = current_hunk.as_mut() {
                if line.len() < combined_prefix || !line.is_char_boundary(combined_prefix) {
                    continue;
                }
                let (marks, content) = line.split_at(combined_prefix);
                if !marks.chars().all(|c| c == ' ' || c == '+' || c == '-') {
                    continue;
                }
                if marks.contains('-') {
                    deletions += 1;
                    hunk.lines.push(DiffLine {
                        kind: "del".to_string(),
                        old_line: None,
                        new_line: None,
                        text: content.to_string(),
                    });
                } else {
                    let kind = if marks.contains('+') {
                        additions += 1;
                        "add"
                    } else {
                        "ctx"
                    };
                    hunk.lines.push(DiffLine {
                        kind: kind.to_string(),
                        old_line: None,
                        new_line: Some(new_ln),
                        text: content.to_string(),
                    });
                    new_ln += 1;
                }
            }
            continue;
        }

        if let Some(hunk) = current_hunk.as_mut() {
            if let Some(content) = line.strip_prefix('+') {
                additions += 1;
                hunk.lines.push(DiffLine {
                    kind: "add".to_string(),
                    old_line: None,
                    new_line: Some(new_ln),
                    text: content.to_string(),
                });
                new_ln += 1;
            } else if let Some(content) = line.strip_prefix('-') {
                deletions += 1;
                hunk.lines.push(DiffLine {
                    kind: "del".to_string(),
                    old_line: Some(old_ln),
                    new_line: None,
                    text: content.to_string(),
                });
                old_ln += 1;
            } else if let Some(content) = line.strip_prefix(' ') {
                hunk.lines.push(DiffLine {
                    kind: "ctx".to_string(),
                    old_line: Some(old_ln),
                    new_line: Some(new_ln),
                    text: content.to_string(),
                });
                old_ln += 1;
                new_ln += 1;
            }
        }
    }

    if let Some(h) = current_hunk.take() {
        hunks.push(h);
    }

    DiffResult {
        title,
        additions,
        deletions,
        is_binary,
        hunks,
        image_diff: None,
    }
}

const IMAGE_MAX_BYTES: usize = 8 * 1024 * 1024;
const UNTRACKED_MAX_BYTES: usize = 2 * 1024 * 1024;

async fn read_file_limited(path: &Path, limit: usize) -> Result<(Vec<u8>, bool), String> {
    use tokio::io::AsyncReadExt;
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("ファイルの読み込みに失敗しました: {e}"))?;
    let mut buf = Vec::new();
    file.take((limit as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .await
        .map_err(|e| format!("ファイルの読み込みに失敗しました: {e}"))?;
    let truncated = buf.len() > limit;
    if truncated {
        buf.truncate(limit);
    }
    Ok((buf, truncated))
}

pub(crate) fn image_mime(path: &str) -> Option<&'static str> {
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 0x3f) as usize] as char } else { '=' });
    }
    out
}

async fn run_git_bytes(repo_path: &str, args: &[&str]) -> Option<Vec<u8>> {
    let output = git_command(repo_path, args, true, false).output().await.ok()?;
    if output.status.success() {
        Some(output.stdout)
    } else {
        None
    }
}

enum ImageSide {
    Missing,
    TooLarge(u64),
    Data(Vec<u8>),
}

impl ImageSide {
    fn byte_len(&self) -> Option<u64> {
        match self {
            Self::Missing => None,
            Self::TooLarge(n) => Some(*n),
            Self::Data(b) => Some(b.len() as u64),
        }
    }
}

async fn load_git_image(repo_path: &str, spec: &str) -> ImageSide {
    let Ok(size_out) = run_git(repo_path, &["cat-file", "-s", spec]).await else {
        return ImageSide::Missing;
    };
    if let Ok(size) = size_out.trim().parse::<u64>() {
        if size > IMAGE_MAX_BYTES as u64 {
            return ImageSide::TooLarge(size);
        }
    }
    match run_git_bytes(repo_path, &["show", spec]).await {
        Some(b) if b.len() > IMAGE_MAX_BYTES => ImageSide::TooLarge(b.len() as u64),
        Some(b) => ImageSide::Data(b),
        None => ImageSide::Missing,
    }
}

async fn load_worktree_image(repo_path: &str, file_path: &str) -> ImageSide {
    let Ok(full) = repo_rel_path(repo_path, file_path) else {
        return ImageSide::Missing;
    };
    let Ok(meta) = tokio::fs::metadata(&full).await else {
        return ImageSide::Missing;
    };
    if !meta.is_file() {
        return ImageSide::Missing;
    }
    if meta.len() > IMAGE_MAX_BYTES as u64 {
        return ImageSide::TooLarge(meta.len());
    }
    match read_file_limited(&full, IMAGE_MAX_BYTES).await {
        Ok((_, true)) => ImageSide::TooLarge((IMAGE_MAX_BYTES + 1) as u64),
        Ok((b, false)) => ImageSide::Data(b),
        Err(_) => ImageSide::Missing,
    }
}

pub(crate) async fn build_image_diff(
    repo_path: &str,
    file_path: &str,
    before_spec: Option<&str>,
    after_spec: Option<&str>,
    after_worktree: bool,
) -> Option<ImageDiff> {
    let mime = image_mime(file_path)?;
    let before = match before_spec {
        Some(spec) => load_git_image(repo_path, spec).await,
        None => ImageSide::Missing,
    };
    let after = if after_worktree {
        load_worktree_image(repo_path, file_path).await
    } else if let Some(spec) = after_spec {
        load_git_image(repo_path, spec).await
    } else {
        ImageSide::Missing
    };
    if matches!(before, ImageSide::Missing) && matches!(after, ImageSide::Missing) {
        return None;
    }
    let before_bytes = before.byte_len();
    let after_bytes = after.byte_len();
    let too_large = matches!(before, ImageSide::TooLarge(_)) || matches!(after, ImageSide::TooLarge(_));
    if too_large {
        return Some(ImageDiff {
            before: None,
            after: None,
            before_bytes,
            after_bytes,
            too_large: true,
        });
    }
    let to_url = |side: ImageSide| match side {
        ImageSide::Data(b) => Some(format!("data:{mime};base64,{}", encode_base64(&b))),
        _ => None,
    };
    Some(ImageDiff {
        before: to_url(before),
        after: to_url(after),
        before_bytes,
        after_bytes,
        too_large: false,
    })
}

pub async fn get_working_diff(
    repo_path: &str,
    file_path: &str,
    staged: bool,
    is_untracked: bool,
    ignore_whitespace: bool,
) -> Result<DiffResult, String> {
    let full_path = repo_rel_path(repo_path, file_path)?;
    if is_untracked {
        if full_path.is_dir() {
            // 未追跡のフォルダ (入れ子のリポジトリ等) は中身を読まずにフォルダ内の一覧を示す
            let mut names = Vec::new();
            if let Ok(mut rd) = tokio::fs::read_dir(&full_path).await {
                while let Ok(Some(entry)) = rd.next_entry().await {
                    let mut name = entry.file_name().to_string_lossy().into_owned();
                    if entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false) {
                        name.push('/');
                    }
                    names.push(name);
                    if names.len() >= 200 {
                        break;
                    }
                }
            }
            names.sort();
            let lines = names
                .into_iter()
                .map(|text| DiffLine {
                    kind: "ctx".to_string(),
                    old_line: None,
                    new_line: None,
                    text,
                })
                .collect();
            let is_repo = full_path.join(".git").exists();
            let header = if is_repo {
                "(未追跡のフォルダ: 別の Git リポジトリ / worktree)"
            } else {
                "(未追跡のフォルダ)"
            };
            return Ok(DiffResult {
                title: file_path.to_string(),
                additions: 0,
                deletions: 0,
                is_binary: false,
                hunks: vec![DiffHunk {
                    header: header.to_string(),
                    lines,
                }],
                image_diff: None,
            });
        }
        let (bytes, _truncated) = read_file_limited(&full_path, UNTRACKED_MAX_BYTES).await?;

        if bytes.iter().take(8000).any(|&b| b == 0) {
            let image_diff = build_image_diff(repo_path, file_path, None, None, true).await;
            return Ok(DiffResult {
                title: file_path.to_string(),
                additions: 0,
                deletions: 0,
                is_binary: true,
                hunks: Vec::new(),
                image_diff,
            });
        }

        let content = String::from_utf8_lossy(&bytes);
        let mut lines = Vec::new();
        for (i, l) in content.lines().take(1500).enumerate() {
            lines.push(DiffLine {
                kind: "add".to_string(),
                old_line: None,
                new_line: Some((i + 1) as u32),
                text: l.to_string(),
            });
        }
        let additions = lines.len() as u32;
        return Ok(DiffResult {
            title: file_path.to_string(),
            additions,
            deletions: 0,
            is_binary: false,
            hunks: vec![DiffHunk {
                header: format!("@@ -0,0 +1,{additions} @@ (新規ファイル)"),
                lines,
            }],
            image_diff: None,
        });
    }

    // ステージ済み / 未ステージのどちらかの差分だけを返す (もう一方へは切り替えない。
    // 切り替えるとラベルと中身が食い違い、hunk 操作も失敗する)
    let mut args = vec!["-c", "diff.noprefix=false", "diff", "--no-ext-diff"];
    if staged {
        args.push("--cached");
    }
    if ignore_whitespace {
        args.push("-w");
    }
    args.push("--");
    args.push(file_path);
    let raw = run_git(repo_path, &args).await?;

    let mut res = parse_unified_diff(file_path.to_string(), &raw);
    if res.is_binary && image_mime(file_path).is_some() {
        let before_spec = if staged {
            format!("HEAD:{file_path}")
        } else {
            format!(":{file_path}")
        };
        let after_spec = if staged {
            Some(format!(":{file_path}"))
        } else {
            None
        };
        res.image_diff = build_image_diff(
            repo_path,
            file_path,
            Some(&before_spec),
            after_spec.as_deref(),
            !staged,
        )
        .await;
    }
    Ok(res)
}

pub async fn get_commit_file_diff(
    repo_path: &str,
    hash: &str,
    file_path: &str,
    ignore_whitespace: bool,
) -> Result<DiffResult, String> {
    let hash = valid_rev(hash)?;
    let mut args = vec!["show", "-m", "--first-parent"];
    if ignore_whitespace {
        args.push("-w");
    }
    args.extend(["--format=", hash, "--", file_path]);
    let raw = run_git(repo_path, &args).await?;

    let short: String = hash.chars().take(7).collect();
    let mut res = parse_unified_diff(format!("{short} · {file_path}"), &raw);
    if res.is_binary && image_mime(file_path).is_some() {
        let before = format!("{hash}^:{file_path}");
        let after = format!("{hash}:{file_path}");
        res.image_diff = build_image_diff(repo_path, file_path, Some(&before), Some(&after), false).await;
    }
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_branches_propagates_git_errors() {
        let dir = std::env::temp_dir().join(format!("sidegit_not_repo_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let res = tauri::async_runtime::block_on(list_branches(dir.to_str().unwrap()));
        assert!(res.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn valid_rev_rejects_options_and_control_chars() {
        for bad in ["", "   ", "-f", "--contents=/etc/passwd", "a..b", "main\nfoo", "a b"] {
            assert!(valid_rev(bad).is_err(), "{bad}");
        }
        for ok in ["HEAD", "main", "origin/feature/日本語", "0123456789abcdef"] {
            assert!(valid_rev(ok).is_ok(), "{ok}");
        }
    }

    #[test]
    fn streams_git_progress_and_keeps_diagnostics() {
        let input = "Receiving: 1%\rReceiving: 85%\rReceiving: 100%\n警告\r\nfatal: failed";
        let mut lines = Vec::new();
        let stderr = tauri::async_runtime::block_on(read_progress(input.as_bytes(), |line| {
            lines.push(line);
        })).unwrap();
        assert_eq!(lines, ["Receiving: 1%", "Receiving: 85%", "Receiving: 100%", "警告", "fatal: failed"]);
        assert_eq!(stderr, "Receiving: 100%\n警告\r\nfatal: failed".as_bytes());
    }

    #[test]
    fn parses_combined_diff_of_conflicted_file() {
        let raw = "diff --cc f\nindex 1,2..0\n--- a/f\n+++ b/f\n@@@ -1,1 -1,1 +1,5 @@@\n++<<<<<<< HEAD\n +c\n++=======\n+ b\n++>>>>>>> b\n";
        let d = parse_unified_diff("f".into(), raw);
        assert_eq!(d.hunks.len(), 1);
        let kinds: Vec<&str> = d.hunks[0].lines.iter().map(|l| l.kind.as_str()).collect();
        assert_eq!(kinds, ["add", "add", "add", "add", "add"]);
        assert_eq!(d.hunks[0].lines[1].text, "c");
        assert_eq!(d.hunks[0].lines[0].new_line, Some(1));
    }

    fn sh(dir: &Path, args: &[&str]) -> String {
        let o = std::process::Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).to_string()
    }

    #[test]
    fn fetch_pull_and_push_with_progress() {
        let dir = std::env::temp_dir().join(format!("sidegit_transfer_{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        sh(&dir, &["init", "-q", "origin"]);
        let origin = dir.join("origin");
        sh(&origin, &["config", "user.email", "t@t"]);
        sh(&origin, &["config", "user.name", "t"]);
        sh(&origin, &["commit", "--allow-empty", "-qm", "init"]);
        sh(&dir, &["clone", "-q", "origin", "client"]);
        std::fs::write(origin.join("test.txt"), "updated").unwrap();
        sh(&origin, &["add", "test.txt"]);
        sh(&origin, &["commit", "-qm", "update"]);

        let client = dir.join("client");
        let path = client.to_str().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let progress = Progress::new(move |msg| {
            tx.send(msg).unwrap();
            Ok(())
        });
        tauri::async_runtime::block_on(async {
            fetch_repo(path, progress).await.unwrap();
            assert!(rx.try_iter().any(|msg| matches!(msg,
                tauri::ipc::InvokeResponseBody::Json(line) if line.starts_with('"')
            )));
            assert!(!client.join("test.txt").exists());
            pull_repo(path, Progress::new(|_| Ok(())), None).await.unwrap();
            assert_eq!(std::fs::read_to_string(client.join("test.txt")).unwrap(), "updated");
            sh(&client, &["checkout", "-qb", "publish"]);
            sh(&client, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "publish"]);
            let (tx, rx) = std::sync::mpsc::channel();
            let progress = Progress::new(move |msg| {
                tx.send(msg).unwrap();
                Ok(())
            });
            crate::ext_branches::ext_push_branch(path.into(), progress, None).await.unwrap();
            assert!(rx.try_iter().any(|msg| matches!(msg,
                tauri::ipc::InvokeResponseBody::Json(line) if line.contains('%')
            )));
            assert_eq!(sh(&client, &["rev-parse", "@{u}"]), sh(&origin, &["rev-parse", "publish"]));
        });
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// "[ab].md" への操作が、ワイルドカードとして一致する "a.md" / "xy.txt" に及ばないこと
    #[test]
    fn bracket_file_names_are_matched_literally() {
        let dir = std::env::temp_dir().join(format!("sidegit_literal_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q"]);
        sh(&dir, &["config", "user.email", "t@t"]);
        sh(&dir, &["config", "user.name", "t"]);
        std::fs::write(dir.join("a.md"), "1\n").unwrap();
        std::fs::write(dir.join("[ab].md"), "1\n").unwrap();
        sh(&dir, &["add", "."]);
        sh(&dir, &["commit", "-qm", "init"]);
        std::fs::write(dir.join("a.md"), "2\n").unwrap();
        std::fs::write(dir.join("[ab].md"), "2\n").unwrap();
        std::fs::write(dir.join("[x]y.txt"), "u\n").unwrap();
        std::fs::write(dir.join("xy.txt"), "u\n").unwrap();
        let repo = dir.to_str().unwrap();
        let staged = || sh(&dir, &["diff", "--cached", "--name-only"]);

        tauri::async_runtime::block_on(async {
            let d = get_working_diff(repo, "[ab].md", false, false, false).await.unwrap();
            assert_eq!((d.hunks.len(), d.additions, d.deletions), (1, 1, 1));

            stage_file(repo, "[ab].md").await.unwrap();
            assert_eq!(staged().trim(), "[ab].md");

            sh(&dir, &["add", "a.md"]);
            unstage_file(repo, "[ab].md").await.unwrap();
            assert_eq!(staged().trim(), "a.md");

            discard_file(repo, "[x]y.txt", true).await.unwrap();
            assert!(!dir.join("[x]y.txt").exists());
            assert!(dir.join("xy.txt").exists(), "無関係な未追跡ファイルが削除された");
        });
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stage_and_unstage_multiple_files() {
        let dir = std::env::temp_dir().join(format!("sidegit_batch_stage_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q"]);
        sh(&dir, &["config", "user.email", "t@t"]);
        sh(&dir, &["config", "user.name", "t"]);
        for name in ["f1.txt", "f2.txt", "f3.txt", "f4.txt"] {
            std::fs::write(dir.join(name), "1\n").unwrap();
        }
        sh(&dir, &["add", "."]);
        sh(&dir, &["commit", "-qm", "init"]);
        for name in ["f1.txt", "f2.txt", "f3.txt", "f4.txt"] {
            std::fs::write(dir.join(name), "2\n").unwrap();
        }
        let repo = dir.to_str().unwrap();
        let staged = || {
            let mut out: Vec<String> = sh(&dir, &["diff", "--cached", "--name-only"])
                .lines()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            out.sort();
            out
        };

        tauri::async_runtime::block_on(async {
            let target = vec!["f1.txt".to_string(), "f2.txt".to_string(), "f3.txt".to_string()];
            stage_files(repo, &target).await.unwrap();
            assert_eq!(staged(), target);

            let unstage_target = vec!["f1.txt".to_string(), "f3.txt".to_string()];
            unstage_files(repo, &unstage_target).await.unwrap();
            assert_eq!(staged(), vec!["f2.txt".to_string()]);

            // 空リストはエラーにせず何もしない
            stage_files(repo, &[]).await.unwrap();
            unstage_files(repo, &[]).await.unwrap();
            assert_eq!(staged(), vec!["f2.txt".to_string()]);
        });
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stage_and_unstage_multiple_files_without_head() {
        let dir = std::env::temp_dir().join(format!("sidegit_batch_no_head_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q"]);
        for name in ["a.txt", "b.txt", "c.txt"] {
            std::fs::write(dir.join(name), "1\n").unwrap();
        }
        let repo = dir.to_str().unwrap();
        let staged = || {
            let mut out: Vec<String> = sh(&dir, &["ls-files", "--cached"])
                .lines()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            out.sort();
            out
        };

        tauri::async_runtime::block_on(async {
            stage_files(repo, &["a.txt".into(), "b.txt".into()]).await.unwrap();
            assert_eq!(staged(), vec!["a.txt", "b.txt"]);
            unstage_files(repo, &["a.txt".into(), "b.txt".into()]).await.unwrap();
            assert!(staged().is_empty());
        });
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plain_diff_still_parses() {
        let raw = "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n";
        let d = parse_unified_diff("f".into(), raw);
        assert_eq!((d.additions, d.deletions), (1, 1));
        assert_eq!(d.hunks[0].lines[2].new_line, Some(2));
    }
}
