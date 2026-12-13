// Feature module: search - server-side commit search (git log filtering)
use crate::git::{run_git, run_git_glob};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub hash: String,
    pub short_hash: String,
    pub parents: Vec<String>,
    pub subject: String,
    pub author: String,
    pub date: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub hits: Vec<SearchHit>,
    pub has_more: bool,
}

const FMT: &str = "--format=%H%x1f%P%x1f%an%x1f%at%x1f%ad%x1f%s";

fn parse_line(line: &str) -> Option<SearchHit> {
    let f: Vec<&str> = line.split('\x1f').collect();
    if f.len() < 6 || f[0].len() < 7 {
        return None;
    }
    Some(SearchHit {
        hash: f[0].to_string(),
        short_hash: f[0].chars().take(7).collect(),
        parents: f[1].split_whitespace().map(|s| s.to_string()).collect(),
        author: f[2].to_string(),
        timestamp: f[3].parse().unwrap_or(0),
        date: f[4].to_string(),
        subject: f[5..].join("\x1f"),
    })
}

/// コミット検索。text は件名・本文 (--grep)、author は作者、path はそのパスに触れたコミット。
#[tauri::command]
pub async fn search_commits(
    repo_path: String,
    text: Option<String>,
    author: Option<String>,
    path: Option<String>,
    after: Option<String>,
    before: Option<String>,
    refname: Option<String>,
    limit: Option<usize>,
) -> Result<SearchResult, String> {
    let limit = limit.unwrap_or(300).clamp(1, 5000);
    let nonempty = |v: &Option<String>| v.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let text = nonempty(&text);
    let author = nonempty(&author);
    let path = nonempty(&path);
    let after = nonempty(&after);
    let before = nonempty(&before);
    let refname = nonempty(&refname);

    let mut args: Vec<String> = vec![
        "log".into(),
        format!("-n{}", limit + 1),
        "--date=short".into(),
        "-i".into(),
        "-F".into(),
        FMT.into(),
    ];
    match &refname {
        Some(r) => {
            if r.starts_with('-') {
                return Err("不正なブランチ名です".into());
            }
            args.push(r.clone());
        }
        None => {
            // --all は refs/copilot/ 等の非ブランチ ref まで拾うため使わない
            for a in ["--branches", "--remotes", "--tags", "HEAD"] {
                args.push(a.into());
            }
        }
    }
    if let Some(t) = &text {
        args.push(format!("--grep={}", t));
    }
    if let Some(a) = &author {
        args.push(format!("--author={}", a));
    }
    if let Some(d) = &after {
        args.push(format!("--since={}", d));
    }
    if let Some(d) = &before {
        args.push(format!("--until={}", d));
    }
    args.push("--".into());
    if let Some(p) = &path {
        args.push(p.clone());
    }

    let refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    // path: はユーザーが入力するパターンなので、ワイルドカード (*.rs など) を有効にする
    let out = run_git_glob(&repo_path, &refs).await?;
    let mut hits: Vec<SearchHit> = out.lines().filter_map(parse_line).collect();

    // 自由入力がハッシュ (先頭一致) ならそのコミットを先頭に加える
    if let Some(t) = &text {
        let is_hex = t.len() >= 4 && t.len() <= 40 && t.chars().all(|c| c.is_ascii_hexdigit());
        if is_hex && path.is_none() && author.is_none() {
            let spec = format!("{}^{{commit}}", t);
            if let Ok(h) = run_git(&repo_path, &["rev-parse", "--verify", "--quiet", &spec]).await {
                let h = h.trim().to_string();
                if !h.is_empty() && !hits.iter().any(|x| x.hash == h) {
                    if let Ok(o) = run_git(&repo_path, &["log", "-n1", "--date=short", FMT, &h, "--"]).await {
                        if let Some(hit) = o.lines().next().and_then(parse_line) {
                            hits.insert(0, hit);
                        }
                    }
                }
            }
        }
    }

    let has_more = hits.len() > limit;
    hits.truncate(limit);
    Ok(SearchResult { hits, has_more })
}
