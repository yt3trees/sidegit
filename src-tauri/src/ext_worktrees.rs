use crate::git::{parse_unified_diff, run_git, DiffResult};
use serde::Serialize;
use std::path::Path;

#[derive(Default, Serialize)]
pub struct Tree {
    pub path: String,
    branch: String,
    head: String,
    primary: bool,
    current: bool,
    locked: bool,
    unavailable: bool,
    pub changes: Vec<Change>,
    ahead: Option<usize>,
    latest: Option<Entry>,
    error: Option<String>,
}

#[derive(Serialize)]
pub struct Change {
    pub path: String,
    index: char,
    work: char,
}

#[derive(Serialize)]
pub struct Entry {
    hash: String,
    timestamp: i64,
    author: String,
    subject: String,
}

#[derive(Serialize)]
pub struct Overview {
    pub trees: Vec<Tree>,
    refs: Vec<String>,
    base: String,
    pub overlaps: Vec<Overlap>,
}

#[derive(Serialize)]
pub struct Overlap {
    pub path: String,
    trees: Vec<usize>,
    pub nearby: bool,
    start: Option<String>,
}

// Compare old-side line numbers in a common ancestor, even across different HEADs.
fn ranges(patch: &str) -> Vec<(u64, u64)> {
    patch
        .lines()
        .filter_map(|line| {
            let old = line.strip_prefix("@@ -")?.split_whitespace().next()?;
            let (line, count) = old.split_once(',').unwrap_or((old, "1"));
            let first: u64 = line.parse().ok()?;
            let count: u64 = count.parse().ok()?;
            Some((first, first.saturating_add(count.saturating_sub(1))))
        })
        .collect()
}

async fn overlaps(repo: &str, trees: &[Tree]) -> Vec<Overlap> {
    let mut files = std::collections::BTreeMap::<&str, Vec<usize>>::new();
    for (i, tree) in trees.iter().enumerate() {
        if tree.unavailable || tree.error.is_some() {
            continue;
        }
        for change in &tree.changes {
            files.entry(&change.path).or_default().push(i);
        }
    }
    let mut result = Vec::new();
    let mut budget = 24;
    for (path, ids) in files.into_iter().filter(|(_, ids)| ids.len() > 1) {
        let mut item = Overlap {
            path: path.into(),
            trees: ids,
            nearby: false,
            start: None,
        };
        // Bound the number of Git processes during background polling.
        if budget >= item.trees.len() {
            budget -= item.trees.len();
            let mut args = vec!["merge-base", "--octopus"];
            args.extend(item.trees.iter().map(|&i| trees[i].head.as_str()));
            if let Ok(base) = run_git(repo, &args).await {
                let start = base.trim();
                let mut seen: Vec<(u64, u64)> = Vec::new();
                for &i in &item.trees {
                    let Ok(patch) = run_git(
                        &trees[i].path,
                        &[
                            "diff",
                            "--no-ext-diff",
                            "--no-textconv",
                            "--no-renames",
                            "-U0",
                            start,
                            "--",
                            path,
                        ],
                    )
                    .await
                    else {
                        continue;
                    };
                    let lines = ranges(&patch);
                    // Old-side hunks are ordered. Skip ranges already behind this hunk.
                    let mut previous = seen.iter().peekable();
                    item.nearby = lines.iter().any(|&(a, b)| {
                        while previous
                            .peek()
                            .is_some_and(|&&(_, y)| y.saturating_add(3) < a)
                        {
                            previous.next();
                        }
                        previous
                            .peek()
                            .is_some_and(|&&(x, _)| x <= b.saturating_add(3))
                    });
                    if item.nearby {
                        break;
                    }
                    seen.extend(lines);
                    seen.sort_unstable();
                }
                item.start = Some(start.into());
            }
        }
        result.push(item);
    }
    result.sort_by_key(|o| !o.nearby);
    result
}

async fn registered(repo: &str) -> Result<Vec<Tree>, String> {
    let raw = run_git(repo, &["worktree", "list", "--porcelain", "-z"]).await?;
    let root = std::fs::canonicalize(repo).map_err(|e| e.to_string())?;
    let mut trees = Vec::new();
    for record in raw.split("\0\0").filter(|s| !s.is_empty()) {
        let mut t = Tree {
            primary: trees.is_empty(),
            ..Default::default()
        };
        for field in record.split('\0') {
            let (key, value) = field.split_once(' ').unwrap_or((field, ""));
            match key {
                "worktree" => t.path = value.to_owned(),
                "HEAD" => t.head = value.to_owned(),
                "branch" => t.branch = value.trim_start_matches("refs/heads/").to_owned(),
                "locked" => t.locked = true,
                "bare" | "prunable" => t.unavailable = true,
                _ => {}
            }
        }
        match std::fs::canonicalize(&t.path) {
            Ok(path) => t.current = root.starts_with(path),
            Err(_) => t.unavailable = true,
        }
        trees.push(t);
    }
    Ok(trees)
}

async fn changes(path: &str) -> Result<Vec<Change>, String> {
    let raw = run_git(
        path,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "-uall",
        ],
    )
    .await?;
    Ok(raw
        .split_terminator('\0')
        .filter_map(|line| {
            let mut chars = line.chars();
            Some(Change {
                index: chars.next()?,
                work: chars.next()?,
                path: line.get(3..)?.into(),
            })
        })
        .collect())
}

fn entries(raw: &str) -> Vec<Entry> {
    raw.lines()
        .filter_map(|line| {
            let mut fields = line.splitn(4, '\0');
            Some(Entry {
                hash: fields.next()?.into(),
                timestamp: fields.next()?.parse().ok()?,
                author: fields.next()?.into(),
                subject: fields.next()?.into(),
            })
        })
        .collect()
}

const FORMAT: &str = "--format=%H%x00%ct%x00%an%x00%s";

async fn inspect(t: &mut Tree, base: &str) -> Result<(), String> {
    t.changes = changes(&t.path).await?;
    if t.head.trim_matches('0').is_empty() {
        return Ok(());
    }
    t.latest = entries(&run_git(&t.path, &["log", "-1", FORMAT, &t.head, "--"]).await?).pop();
    if !base.is_empty() {
        let range = format!("{base}..{}", t.head);
        t.ahead = run_git(&t.path, &["rev-list", "--count", &range, "--"])
            .await?
            .trim()
            .parse()
            .ok();
    }
    Ok(())
}

#[tauri::command]
pub async fn worktree_list(repo_path: String, base: String) -> Result<Overview, String> {
    let mut trees = registered(&repo_path).await?;
    let raw = run_git(
        &repo_path,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes",
        ],
    )
    .await?;
    let refs: Vec<String> = raw
        .lines()
        .filter(|s| !s.ends_with("/HEAD"))
        .map(String::from)
        .collect();
    let primary = trees
        .first()
        .map(|t| format!("refs/heads/{}", t.branch))
        .unwrap_or_default();
    let base = [
        base,
        "refs/heads/main".into(),
        "refs/heads/master".into(),
        primary,
    ]
    .into_iter()
    .find(|b| refs.contains(b))
    .or_else(|| refs.first().cloned())
    .unwrap_or_default();
    for tree in &mut trees {
        if !tree.unavailable {
            tree.error = inspect(tree, &base).await.err();
        }
    }
    let overlaps = overlaps(&repo_path, &trees).await;
    Ok(Overview {
        trees,
        refs,
        base,
        overlaps,
    })
}

fn validate_base(base: &str) -> Result<(), String> {
    if base.starts_with("refs/heads/") || base.starts_with("refs/remotes/") {
        Ok(())
    } else {
        Err("比較元のブランチを選択してください".into())
    }
}

#[tauri::command]
pub async fn worktree_commits(
    repo_path: String,
    base: String,
    skip: usize,
) -> Result<Vec<Entry>, String> {
    validate_base(&base)?;
    let raw = run_git(
        &repo_path,
        &[
            "log",
            FORMAT,
            "-100",
            &format!("--skip={skip}"),
            &format!("{base}..HEAD"),
            "--",
        ],
    )
    .await?;
    Ok(entries(&raw))
}

#[derive(Serialize)]
pub struct Comparison {
    pub start: String,
    pub files: Vec<Change>,
}

#[tauri::command]
pub async fn worktree_compare(repo_path: String, base: String) -> Result<Comparison, String> {
    validate_base(&base)?;
    let start = run_git(&repo_path, &["merge-base", &base, "HEAD"])
        .await
        .map_err(|_| "共通の分岐点が見つかりません".to_string())?
        .trim()
        .to_owned();
    let raw = run_git(
        &repo_path,
        &["diff", "--no-renames", "--name-status", "-z", &start, "--"],
    )
    .await?;
    let mut fields = raw.split_terminator('\0');
    let mut files = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        files.push(Change {
            path: path.into(),
            index: ' ',
            work: status.chars().next().unwrap_or('M'),
        });
    }
    files.extend(
        changes(&repo_path)
            .await?
            .into_iter()
            .filter(|c| c.work == '?'),
    );
    Ok(Comparison { start, files })
}

#[tauri::command]
pub async fn worktree_diff(
    repo_path: String,
    start: String,
    file_path: String,
) -> Result<DiffResult, String> {
    if !matches!(start.len(), 40 | 64) || !start.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("分岐点が無効です".into());
    }
    let raw = run_git(
        &repo_path,
        &["diff", "--no-renames", &start, "--", &file_path],
    )
    .await?;
    Ok(parse_unified_diff(file_path, &raw))
}

#[tauri::command]
pub async fn worktree_add(
    repo_path: String,
    path: String,
    branch: String,
    base: String,
    existing: bool,
) -> Result<(), String> {
    if !Path::new(&path).is_absolute() {
        return Err("作成先を絶対パスで指定してください".into());
    }
    if branch.starts_with('-') || branch.starts_with("@{") {
        return Err("ブランチ名が無効です".into());
    }
    run_git(&repo_path, &["check-ref-format", "--branch", &branch]).await?;
    if existing {
        run_git(
            &repo_path,
            &["show-ref", "--verify", &format!("refs/heads/{branch}")],
        )
        .await?;
        run_git(&repo_path, &["worktree", "add", "--", &path, &branch]).await?;
    } else {
        validate_base(&base)?;
        run_git(
            &repo_path,
            &["worktree", "add", "-b", &branch, "--", &path, &base],
        )
        .await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn worktree_remove(
    repo_path: String,
    path: String,
    head: String,
    branch: String,
) -> Result<(), String> {
    let t = registered(&repo_path)
        .await?
        .into_iter()
        .find(|t| t.path == path)
        .ok_or("登録されていない Worktree です")?;
    if t.primary || t.current || t.locked || t.unavailable || t.head != head || t.branch != branch {
        return Err("削除できないか、状態が変わりました。一覧を更新してください".into());
    }
    // git worktree remove は ignored ファイルも消すため、確認時点以降の変更も含めて再検査する。
    let status = run_git(
        &path,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain",
            "--ignored",
            "-uall",
            "--ignore-submodules=none",
        ],
    )
    .await?;
    if !status.is_empty() {
        return Err(
            "未コミットまたは Git 管理外のファイル（ignore 対象を含む）があるため削除できません"
                .into(),
        );
    }
    if branch.is_empty()
        && run_git(
            &repo_path,
            &[
                "for-each-ref",
                "--contains",
                &head,
                "--format=%(refname)",
                "refs/heads",
                "refs/remotes",
            ],
        )
        .await?
        .trim()
        .is_empty()
    {
        return Err("Detached HEAD のコミットを先にブランチに保存してください".into());
    }
    run_git(&repo_path, &["worktree", "remove", "--", &path]).await?;
    Ok(())
}

#[tauri::command]
pub fn worktree_code(path: String) -> Result<(), String> {
    if !Path::new(&path).is_absolute() || !Path::new(&path).is_dir() {
        return Err("フォルダが見つかりません".into());
    }
    #[cfg(windows)]
    {
        let exe = [
            ("LOCALAPPDATA", r"Programs\Microsoft VS Code\Code.exe"),
            ("ProgramFiles", r"Microsoft VS Code\Code.exe"),
            ("ProgramFiles(x86)", r"Microsoft VS Code\Code.exe"),
        ]
        .into_iter()
        .filter_map(|(var, rel)| std::env::var_os(var).map(|p| Path::new(&p).join(rel)))
        .find(|p| p.is_file())
        .ok_or("VS Code が標準のインストール先に見つかりません")?;
        std::process::Command::new(exe)
            .arg("--new-window")
            .arg(path)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let mut candidates = vec![std::path::PathBuf::from(
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
        )];
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(
                Path::new(&home)
                    .join("Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
            );
        }
        for exe in candidates {
            if exe.is_file()
                && std::process::Command::new(&exe)
                    .arg("--new-window")
                    .arg(&path)
                    .spawn()
                    .is_ok()
            {
                return Ok(());
            }
        }
        if std::process::Command::new("code")
            .arg("--new-window")
            .arg(&path)
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
        if std::process::Command::new("open")
            .args(["-na", "Visual Studio Code", "--args", "--new-window", &path])
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
        return Err("VS Code が見つかりません。Visual Studio Code をインストールするか、code コマンドを PATH に追加してください".into());
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("code")
            .arg("--new-window")
            .arg(path)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}
