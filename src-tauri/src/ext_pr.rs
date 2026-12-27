// Feature module: pull requests - GitHub / Azure DevOps の PR をログ画面のマップへ出すために読み取る (書き込みはしない)
// HTTP は Windows 標準の curl を使い、依存クレートを増やさない。認証は Git と同じ資格情報を都度借り、保存もログ出力もしない
use crate::ext_logview::{lv_revision_files, LvFile};
use crate::ext_repo_settings::{list_remotes, parse_remote_url};
use crate::git::{git_command, run_git};
use serde::Serialize;
use serde_json::{json, Value};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const LIST_LIMIT: usize = 50;
/// 一覧でチェック結果まで取る件数。Azure DevOps は PR ごとに問い合わせが要るため、新しいものに限る
const AZURE_CHECKS_LIMIT: usize = 15;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Host {
    GitHub { owner: String, repo: String },
    /// base は組織まで (https://dev.azure.com/org)。各要素は URL エンコード済み
    Azure { base: String, project: String, repo: String },
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrChecks {
    pub total: u32,
    pub passed: u32,
    pub failed: u32,
    pub pending: u32,
    /// 件数が多く、一部しか取得できていない
    pub partial: bool,
    pub items: Vec<PrCheck>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PrCheck {
    pub name: String,
    /// "passed" | "failed" | "pending"
    pub state: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pr {
    pub id: u64,
    pub title: String,
    pub url: String,
    pub author: String,
    /// ISO 8601
    pub created_at: String,
    pub draft: bool,
    pub source: String,
    pub target: String,
    pub head: String,
    pub from_fork: bool,
    pub conflict: bool,
    /// "approved" | "changes" | "waiting" | ""
    pub review: String,
    pub commits: Option<u32>,
    /// None は未取得、total が 0 ならチェックなし
    pub checks: Option<PrChecks>,
    /// 自分が作成した PR
    pub mine: bool,
    /// 自分にレビューが依頼されていて、まだ応じていない
    pub review_requested: bool,
    /// "blocked" (マージ条件を満たしていない) | "behind" (マージ先の取り込みが必要) | ""
    pub merge_state: String,
    /// "open" | "merged" | "closed"
    pub state: String,
    /// マージまたはクローズした日時 (ISO 8601)。開いていれば空
    pub closed_at: String,
    /// マージでできたコミット。開いている間はサービスが作る仮のコミットのことがある
    pub merge_commit: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrList {
    /// "github" | "azure" | "" (対応するリモートがない)
    pub provider: String,
    pub remote: String,
    /// 自分が誰かを判別できたか。できなければ「自分の PR」の区別はつかない
    pub knows_me: bool,
    pub total: u32,
    /// total より多くある可能性がある
    pub more: bool,
    pub prs: Vec<Pr>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDetail {
    pub pr: Pr,
    pub body: String,
    pub files: Vec<LvFile>,
    pub files_total: u32,
    pub commits: Option<u32>,
    pub checks: Option<PrChecks>,
    /// 取得できなかった項目の説明
    pub notes: Vec<String>,
}

// ---------------------------------------------------------------- リモートの判別

/// URL に入れる 1 要素。既にエンコード済みの % はそのまま残す
fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'%' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn host_of(url: &str) -> Option<Host> {
    let parsed = parse_remote_url(url);
    let host = parsed.host?.to_ascii_lowercase();
    let host = host.split(':').next().unwrap_or_default().to_string();
    if host.is_empty()
        || host.starts_with('.')
        || host.ends_with('.')
        || host.contains("..")
        || !host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return None;
    }
    let path = parsed.path?;
    let seg: Vec<String> = path.split('/').filter(|s| !s.is_empty()).map(encode).collect();
    let part = |i: usize| seg.get(i).cloned();
    if host == "github.com" || host == "ssh.github.com" {
        let repo = part(1)?;
        let repo = repo.strip_suffix(".git").unwrap_or(&repo).to_string();
        return Some(Host::GitHub { owner: part(0)?, repo });
    }
    let azure = |org: String, project: String, repo: String| Host::Azure { base: format!("https://dev.azure.com/{org}"), project, repo };
    if parsed.protocol == "ssh" {
        // v3/org/project/repo
        let known = host == "ssh.dev.azure.com" || host.ends_with(".visualstudio.com");
        return (known && seg.first().is_some_and(|s| s == "v3")).then(|| Some(azure(part(1)?, part(2)?, part(3)?)))?;
    }
    if host != "dev.azure.com" && !host.ends_with(".visualstudio.com") {
        return None;
    }
    let git = seg.iter().position(|s| s == "_git")?;
    let repo = part(git + 1)?;
    if host == "dev.azure.com" {
        // プロジェクト名とリポジトリ名が同じときは org/_git/repo と省略される
        return Some(azure(part(0)?, if git >= 2 { part(git - 1)? } else { repo.clone() }, repo));
    }
    let project = match git {
        0 => repo.clone(),
        1 if seg[0].eq_ignore_ascii_case("DefaultCollection") => repo.clone(),
        n => part(n - 1)?,
    };
    Some(Host::Azure { base: format!("https://{host}"), project, repo })
}

/// origin を優先し、なければ対応しているほかのリモートを使う。戻り値は (リモート名, URL, 接続先)
async fn find_host(repo_path: &str) -> Option<(String, String, Host)> {
    let mut remotes = list_remotes(repo_path).await;
    remotes.sort_by_key(|(name, _)| name != "origin");
    remotes.into_iter().find_map(|(name, url)| host_of(&url).map(|h| (name, url, h)))
}

// ---------------------------------------------------------------- 認証と HTTP

struct Credential {
    username: String,
    password: String,
}

/// push / fetch と同じ資格情報を Git から受け取る。サインイン画面は出さない
async fn credential(repo_path: &str, url: &str, host: &Host) -> Option<Credential> {
    let parsed = parse_remote_url(url);
    let (name, path) = match host {
        Host::GitHub { owner, repo } => ("github.com".to_string(), format!("{owner}/{repo}")),
        Host::Azure { base, project, repo } => {
            let rest = base.strip_prefix("https://")?;
            let (h, org) = rest.split_once('/').unwrap_or((rest, ""));
            (h.to_string(), format!("{org}/{project}/_git/{repo}").trim_start_matches('/').to_string())
        }
    };
    let path = if parsed.protocol == "https" { parsed.path.unwrap_or(path) } else { path };
    if name.contains(['\r', '\n', '\0']) || path.contains(['\r', '\n', '\0']) {
        return None;
    }
    let mut input = format!("protocol=https\nhost={name}\npath={path}\n");
    if let (Some(user), "https") = (&parsed.url_username, parsed.protocol.as_str()) {
        if user.contains(['\r', '\n', '\0']) {
            return None;
        }
        input.push_str(&format!("username={user}\n"));
    }
    input.push('\n');

    let mut cmd = git_command(repo_path, &["-c", "core.askPass=", "credential", "fill"], true, false);
    cmd.env("GCM_INTERACTIVE", "never").env("GIT_ASKPASS", "").env("SSH_ASKPASS", "");
    let out = tokio::time::timeout(Duration::from_secs(20), pipe(cmd, &input)).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let get = |key: &str| text.lines().find_map(|l| l.strip_prefix(key)).map(str::to_string);
    Some(Credential { username: get("username=").unwrap_or_default(), password: get("password=").filter(|p| !p.is_empty())? })
}

async fn pipe(mut cmd: Command, input: &str) -> std::io::Result<std::process::Output> {
    cmd.kill_on_drop(true).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(input.as_bytes()).await?;
        stdin.shutdown().await?;
    }
    child.wait_with_output().await
}

/// curl の設定ファイル形式の文字列。改行を残すと別の設定として読まれるため必ずエスケープする
fn quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// トークンがプロセス一覧に出ないよう、URL とヘッダーは引数ではなく標準入力で渡す
fn curl_config(url: &str, auth: Option<&str>, body: Option<&str>) -> String {
    let mut conf = format!("url = {}\nheader = \"User-Agent: SideGit\"\nheader = \"Accept: application/json\"\n", quote(url));
    if let Some(auth) = auth {
        conf.push_str(&format!("{auth}\n"));
    }
    if let Some(body) = body {
        conf.push_str(&format!("header = \"Content-Type: application/json\"\ndata-raw = {}\n", quote(body)));
    }
    conf
}

fn bearer(token: &str) -> String {
    format!("header = {}", quote(&format!("Authorization: Bearer {token}")))
}

/// Entra ID のトークン (JWT) は Bearer、PAT は Basic で送る
fn azure_auth(c: &Credential) -> String {
    if c.password.starts_with("eyJ") && c.password.matches('.').count() == 2 {
        bearer(&c.password)
    } else {
        format!("user = {}", quote(&format!("{}:{}", c.username.replace(':', ""), c.password)))
    }
}

async fn request(url: &str, auth: Option<&str>, body: Option<&str>) -> Result<Value, String> {
    let system = std::env::var("SystemRoot").map(|r| format!("{r}\\System32\\curl.exe")).unwrap_or_default();
    let exe = if std::path::Path::new(&system).is_file() { system } else { "curl".into() };
    let mut cmd = Command::new(exe);
    // -q: 利用者の .curlrc を読まない。リダイレクトは追わない (サインイン画面へ資格情報を送らない)
    cmd.args(["-q", "-sS", "--proto", "=https", "--compressed", "--connect-timeout", "10", "--max-time", "30", "-w", "\n%{http_code}", "-K", "-"]);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = pipe(cmd, &curl_config(url, auth, body)).await.map_err(|e| format!("curl を実行できませんでした: {e}"))?;
    if !out.status.success() {
        return Err(format!("サーバーに接続できませんでした: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (body, status) = text.rsplit_once('\n').unwrap_or(("", &text));
    read_response(status.trim(), body, auth.is_some())
}

fn read_response(status: &str, body: &str, signed_in: bool) -> Result<Value, String> {
    let json: Option<Value> = serde_json::from_str(body).ok();
    let message = json.as_ref().and_then(|j| j["message"].as_str()).unwrap_or_default();
    match (status, json.is_some()) {
        // 検索の POST は成功時に 201 を返す
        ("200" | "201", true) => Ok(json.unwrap_or_default()),
        // Azure DevOps は未認証のとき 203 や 302 でサインイン画面を返す
        ("200" | "203" | "302" | "401", _) => Err(if signed_in {
            "保存済みの資格情報では PR を読み取れません。リポジトリ設定で認証をリセットし、Fetch でサインインし直してください".into()
        } else {
            "サインインが必要です。Fetch などでサインインしてから再試行してください".into()
        }),
        ("403" | "429", _) => Err(format!("PR の読み取りを拒否されました ({status}) {message}").trim().to_string()),
        ("404", _) => Err("リポジトリが見つからないか、PR を読み取る権限がありません".into()),
        _ => Err(format!("PR を取得できませんでした ({status}) {message}").trim().to_string()),
    }
}

// ---------------------------------------------------------------- 応答の変換

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn number(v: &Value) -> Option<u32> {
    v.as_u64().map(|n| n as u32)
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn count_checks(items: Vec<PrCheck>) -> PrChecks {
    let n = |s: &str| items.iter().filter(|i| i.state == s).count() as u32;
    PrChecks { total: items.len() as u32, passed: n("passed"), failed: n("failed"), pending: n("pending"), partial: false, items }
}

fn github_checks(commits: &Value) -> PrChecks {
    let rollup = &commits["nodes"][0]["commit"]["statusCheckRollup"];
    let contexts = &rollup["contexts"];
    let items = list(&contexts["nodes"])
        .iter()
        .filter_map(|c| {
            let run = c["__typename"] == "CheckRun";
            let name = text(&c[if run { "name" } else { "context" }]);
            let result = if !run {
                c["state"].as_str().unwrap_or_default()
            } else if c["status"] == "COMPLETED" {
                c["conclusion"].as_str().unwrap_or_default()
            } else {
                "PENDING"
            };
            let state = match result {
                "SKIPPED" | "NEUTRAL" => return None,
                "SUCCESS" => "passed",
                "PENDING" | "EXPECTED" | "" => "pending",
                _ => "failed",
            };
            Some(PrCheck { name, state: state.into() })
        })
        .collect();
    let mut checks = count_checks(items);
    checks.partial = number(&contexts["totalCount"]).unwrap_or(0) as usize > list(&contexts["nodes"]).len();
    // 取得できた範囲がすべて成功でも、全体の判定が違えば成功とは見せない
    if checks.partial && checks.failed == 0 && checks.pending == 0 {
        let hidden = match rollup["state"].as_str() {
            Some("FAILURE" | "ERROR") => Some("failed"),
            Some("PENDING" | "EXPECTED") => Some("pending"),
            _ => None,
        };
        if let Some(state) = hidden {
            checks.items.push(PrCheck { name: "一覧に含まれないチェック".into(), state: state.into() });
            checks = PrChecks { partial: true, ..count_checks(checks.items) };
        }
    }
    checks
}

fn github_pr(v: &Value, me: &str) -> Pr {
    Pr {
        mine: v["viewerDidAuthor"] == true,
        review_requested: !me.is_empty() && list(&v["reviewRequests"]["nodes"]).iter().any(|r| r["requestedReviewer"]["login"] == me),
        merge_state: match v["mergeStateStatus"].as_str() {
            Some("BLOCKED") => "blocked",
            Some("BEHIND") => "behind",
            _ => "",
        }
        .into(),
        id: v["number"].as_u64().unwrap_or(0),
        title: text(&v["title"]),
        url: text(&v["url"]),
        // 退会したアカウントは null になる
        author: v["author"]["login"].as_str().unwrap_or("ghost").to_string(),
        created_at: text(&v["createdAt"]),
        draft: v["isDraft"] == true,
        source: text(&v["headRefName"]),
        target: text(&v["baseRefName"]),
        head: text(&v["headRefOid"]),
        from_fork: v["isCrossRepository"] == true,
        conflict: v["mergeable"] == "CONFLICTING",
        review: match v["reviewDecision"].as_str() {
            Some("APPROVED") => "approved",
            Some("CHANGES_REQUESTED") => "changes",
            Some("REVIEW_REQUIRED") => "waiting",
            _ => "",
        }
        .into(),
        commits: number(&v["commits"]["totalCount"]),
        checks: Some(github_checks(&v["commits"])),
        state: match v["state"].as_str() {
            Some("MERGED") => "merged",
            Some("CLOSED") => "closed",
            _ => "open",
        }
        .into(),
        closed_at: text(&v["closedAt"]),
        merge_commit: text(&v["mergeCommit"]["oid"]),
    }
}

fn github_data(v: Value) -> Result<Value, String> {
    let repo = &v["data"]["repository"];
    if repo.is_object() {
        let mut repo = repo.clone();
        repo["viewer"] = v["data"]["viewer"]["login"].clone();
        return Ok(repo);
    }
    let error = &v["errors"][0];
    Err(if error["type"] == "NOT_FOUND" {
        "リポジトリが見つからないか、このアカウントに PR を読み取る権限がありません".into()
    } else {
        format!("PR を取得できませんでした: {}", error["message"].as_str().unwrap_or("応答の形式が不明です"))
    })
}

fn azure_pr(v: &Value, base: &str, project: &str, repo: &str, me: &str) -> Pr {
    let id = v["pullRequestId"].as_u64().unwrap_or(0);
    let branch = |k: &str| v[k].as_str().unwrap_or_default().trim_start_matches("refs/heads/").to_string();
    // 10 承認 / 5 提案付きで承認 / 0 未投票 / -5 作成者待ち / -10 却下
    let reviewers = list(&v["reviewers"]);
    let votes: Vec<i64> = reviewers.iter().filter_map(|r| r["vote"].as_i64()).collect();
    let required_waiting = reviewers.iter().any(|r| r["isRequired"] == true && r["vote"].as_i64().unwrap_or(0) <= 0);
    let review = if votes.iter().any(|n| *n < 0) {
        "changes"
    } else if votes.iter().any(|n| *n > 0) && !required_waiting {
        "approved"
    } else if !votes.is_empty() {
        "waiting"
    } else {
        ""
    };
    Pr {
        id,
        title: text(&v["title"]),
        url: format!("{base}/{project}/_git/{repo}/pullrequest/{id}"),
        author: text(&v["createdBy"]["displayName"]),
        created_at: text(&v["creationDate"]),
        draft: v["isDraft"] == true,
        source: branch("sourceRefName"),
        target: branch("targetRefName"),
        head: text(&v["lastMergeSourceCommit"]["commitId"]),
        from_fork: v["forkSource"].is_object(),
        conflict: v["mergeStatus"] == "conflicts",
        review: review.into(),
        commits: None,
        checks: None,
        mine: !me.is_empty() && v["createdBy"]["id"] == me,
        review_requested: !me.is_empty() && reviewers.iter().any(|r| r["id"] == me && r["vote"].as_i64().unwrap_or(0) == 0),
        merge_state: String::new(),
        state: match v["status"].as_str() {
            Some("completed") => "merged",
            Some("abandoned") => "closed",
            _ => "open",
        }
        .into(),
        closed_at: text(&v["closedDate"]),
        merge_commit: text(&v["lastMergeCommit"]["commitId"]),
    }
}

/// ポリシーの評価 (ビルドなど) と、外部サービスが付けた状態をまとめる
/// 戻り値の bool は、レビューの人数や必須担当者の条件を満たしていないか
fn azure_checks(policies: &Value, statuses: &Value) -> (PrChecks, bool) {
    // レビュー担当の人数・必須担当者は「レビュー」として別に出し、外部状態のポリシーは statuses と重なるため除く
    const SKIP: [&str; 3] = [
        "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd",
        "fd2167ab-b0be-447a-8ec8-39368250530e",
        "cbdc66da-9728-4af8-aada-9a5a32e4a226",
    ];
    let mut items = Vec::new();
    let mut blocked = false;
    for p in list(&policies["value"]) {
        let conf = &p["configuration"];
        let kind = conf["type"]["id"].as_str().unwrap_or_default().to_ascii_lowercase();
        if SKIP.contains(&kind.as_str()) || conf["isEnabled"] == false {
            let waiting = matches!(p["status"].as_str(), Some("queued" | "running" | "rejected" | "broken"));
            blocked |= waiting && conf["isEnabled"] != false && conf["isBlocking"] != false;
            continue;
        }
        let state = match p["status"].as_str().unwrap_or_default() {
            "approved" => "passed",
            "rejected" | "broken" => "failed",
            "queued" | "running" => "pending",
            _ => continue,
        };
        let name = conf["settings"]["displayName"].as_str().filter(|s| !s.is_empty()).or(conf["type"]["displayName"].as_str());
        items.push(PrCheck { name: name.unwrap_or("ポリシー").into(), state: state.into() });
    }
    // 同じ種類の状態は更新のたびに追加されるため、最後の 1 件だけを見る
    let mut latest: Vec<(String, u64, &str)> = Vec::new();
    for s in list(&statuses["value"]) {
        let context = &s["context"];
        let name = [&context["genre"], &context["name"]].iter().filter_map(|v| v.as_str()).filter(|v| !v.is_empty()).collect::<Vec<_>>().join("/");
        let id = s["id"].as_u64().unwrap_or(0);
        let state = s["state"].as_str().unwrap_or_default();
        match latest.iter_mut().find(|(n, _, _)| *n == name) {
            Some(old) if old.1 <= id => *old = (name, id, state),
            Some(_) => {}
            None => latest.push((name, id, state)),
        }
    }
    for (name, _, state) in latest {
        let state = match state {
            "succeeded" => "passed",
            "failed" | "error" => "failed",
            "pending" | "notSet" => "pending",
            _ => continue,
        };
        items.push(PrCheck { name, state: state.into() });
    }
    (count_checks(items), blocked)
}

fn azure_files(v: &Value) -> Vec<LvFile> {
    list(&v["changeEntries"])
        .iter()
        .filter(|c| c["item"]["isFolder"] != true)
        .filter_map(|c| {
            let path = c["item"]["path"].as_str().or(c["originalPath"].as_str())?;
            let kind = c["changeType"].as_str().unwrap_or_default();
            let status = if kind.contains("add") {
                "A"
            } else if kind.contains("delete") {
                "D"
            } else if kind.contains("rename") {
                "R"
            } else {
                "M"
            };
            Some(LvFile { path: path.trim_start_matches('/').into(), status: status.into(), additions: None, deletions: None })
        })
        .collect()
}

// ---------------------------------------------------------------- 取得

const GITHUB_LIST: &str = "query($o:String!,$r:String!,$n:Int!){viewer{login} repository(owner:$o,name:$r){pullRequests(states:OPEN,first:$n,orderBy:{field:CREATED_AT,direction:DESC}){totalCount nodes{viewerDidAuthor mergeStateStatus reviewRequests(first:20){nodes{requestedReviewer{... on User{login}}}} number title url isDraft createdAt isCrossRepository headRefName headRefOid baseRefName mergeable reviewDecision author{login} commits(last:1){totalCount nodes{commit{statusCheckRollup{state contexts(first:50){totalCount nodes{__typename ... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}}}}}";
const GITHUB_DETAIL: &str = "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){number title url isDraft createdAt closedAt state mergeCommit{oid} isCrossRepository headRefName headRefOid baseRefName mergeable reviewDecision author{login} body files(first:100){totalCount nodes{path additions deletions changeType}} commits(last:1){totalCount nodes{commit{statusCheckRollup{state contexts(first:100){totalCount nodes{__typename ... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}}}}";
const GITHUB_BY_COMMIT: &str = "query($o:String!,$r:String!,$h:GitObjectID!){repository(owner:$o,name:$r){object(oid:$h){... on Commit{associatedPullRequests(first:10){nodes{number mergeCommit{oid}}}}}}}";

async fn github_query(owner: &str, repo: &str, vars: Value, query: &str, cred: Option<&Credential>) -> Result<Value, String> {
    let Some(cred) = cred else {
        return Err("GitHub の資格情報が見つかりません。Fetch などでサインインしてから再試行してください".into());
    };
    let mut vars = vars;
    vars["o"] = owner.into();
    vars["r"] = repo.into();
    let body = json!({ "query": query, "variables": vars }).to_string();
    github_data(request("https://api.github.com/graphql", Some(&bearer(&cred.password)), Some(&body)).await?)
}

async fn azure_pr_checks(api: String, project_url: String, project_id: String, id: u64, auth: Option<String>) -> Option<(PrChecks, bool)> {
    let artifact = format!("vstfs%3A%2F%2F%2FCodeReview%2FCodeReviewId%2F{project_id}%2F{id}");
    let policy_url = format!("{project_url}/_apis/policy/evaluations?artifactId={artifact}&api-version=7.1-preview.1");
    let status_url = format!("{api}/pullRequests/{id}/statuses?api-version=7.1");
    // どちらかが読めないまま集計すると、失敗を見落として成功に見えるため未取得として扱う
    let policies = request(&policy_url, auth.as_deref(), None).await.ok()?;
    let statuses = request(&status_url, auth.as_deref(), None).await.ok()?;
    Some(azure_checks(&policies, &statuses))
}

/// サインインしている利用者の ID。わからなければ空
async fn azure_me(base: &str, auth: Option<&str>) -> String {
    let found = request(&format!("{base}/_apis/connectionData?api-version=7.1-preview.1"), auth, None).await.unwrap_or_default();
    let user = &found["authenticatedUser"];
    if user["providerDisplayName"] == "Anonymous" {
        return String::new();
    }
    text(&user["id"])
}

/// 開いている PR の一覧。対応するリモートがなければ provider を空にして返す
#[tauri::command]
pub async fn pr_list(repo_path: String) -> Result<PrList, String> {
    let Some((remote, url, host)) = find_host(&repo_path).await else {
        return Ok(PrList { provider: String::new(), remote: String::new(), knows_me: false, total: 0, more: false, prs: Vec::new() });
    };
    let cred = credential(&repo_path, &url, &host).await;
    match host {
        Host::GitHub { owner, repo } => {
            let data = github_query(&owner, &repo, json!({ "n": LIST_LIMIT }), GITHUB_LIST, cred.as_ref()).await?;
            let found = &data["pullRequests"];
            let me = text(&data["viewer"]);
            let prs: Vec<Pr> = list(&found["nodes"]).iter().filter(|v| v.is_object()).map(|v| github_pr(v, &me)).collect();
            Ok(PrList { provider: "github".into(), remote, knows_me: !me.is_empty(), total: number(&found["totalCount"]).unwrap_or(prs.len() as u32), more: false, prs })
        }
        Host::Azure { base, project, repo } => {
            let auth = cred.as_ref().map(azure_auth);
            let api = format!("{base}/{project}/_apis/git/repositories/{repo}");
            let found = request(&format!("{api}/pullrequests?searchCriteria.status=active&$top={LIST_LIMIT}&api-version=7.1"), auth.as_deref(), None).await?;
            let values = list(&found["value"]);
            let me = if values.is_empty() || auth.is_none() { String::new() } else { azure_me(&base, auth.as_deref()).await };
            let mut prs: Vec<Pr> = values.iter().map(|v| azure_pr(v, &base, &project, &repo, &me)).collect();
            let mut jobs = tokio::task::JoinSet::new();
            for (i, v) in values.iter().enumerate().take(AZURE_CHECKS_LIMIT) {
                let project_id = text(&v["repository"]["project"]["id"]);
                let job = azure_pr_checks(api.clone(), format!("{base}/{project}"), project_id, prs[i].id, auth.clone());
                jobs.spawn(async move { (i, job.await) });
            }
            while let Some(done) = jobs.join_next().await {
                if let Ok((i, Some((checks, blocked)))) = done {
                    prs[i].checks = Some(checks);
                    prs[i].merge_state = if blocked { "blocked" } else { "" }.into();
                }
            }
            Ok(PrList { provider: "azure".into(), remote, knows_me: !me.is_empty(), total: prs.len() as u32, more: prs.len() >= LIST_LIMIT, prs })
        }
    }
}

/// カードを開いたときに読む本文・変更ファイル・チェックの内訳
#[tauri::command]
pub async fn pr_detail(repo_path: String, id: u64) -> Result<PrDetail, String> {
    let Some((_, url, host)) = find_host(&repo_path).await else {
        return Err("PR に対応したリモートがありません".into());
    };
    let cred = credential(&repo_path, &url, &host).await;
    read_detail(&repo_path, host, cred, id).await
}

/// そのコミットをマージ (スカッシュを含む) で作った PR。該当がなければ None
#[tauri::command]
pub async fn pr_for_commit(repo_path: String, hash: String) -> Result<Option<PrDetail>, String> {
    if !matches!(hash.len(), 40 | 64) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("コミットハッシュが不正です".into());
    }
    let Some((_, url, host)) = find_host(&repo_path).await else {
        return Ok(None);
    };
    let cred = credential(&repo_path, &url, &host).await;
    let id = match &host {
        Host::GitHub { owner, repo } => {
            github_merged_by(&github_query(owner, repo, json!({ "h": hash }), GITHUB_BY_COMMIT, cred.as_ref()).await?, &hash)
        }
        Host::Azure { base, project, repo } => {
            let auth = cred.as_ref().map(azure_auth);
            let query = json!({ "queries": [{ "type": "lastMergeCommit", "items": [hash] }] }).to_string();
            let url = format!("{base}/{project}/_apis/git/repositories/{repo}/pullrequestquery?api-version=7.1");
            azure_merged_by(&request(&url, auth.as_deref(), Some(&query)).await?, &hash)
        }
    };
    match id {
        Some(id) => read_detail(&repo_path, host, cred, id).await.map(Some),
        None => Ok(None),
    }
}

/// PR の途中のコミットにも PR は紐づくため、マージでできたコミットが一致するものだけを選ぶ
fn github_merged_by(repository: &Value, hash: &str) -> Option<u64> {
    list(&repository["object"]["associatedPullRequests"]["nodes"])
        .iter()
        .find(|p| p["mergeCommit"]["oid"] == hash)
        .and_then(|p| p["number"].as_u64())
}

fn azure_merged_by(found: &Value, hash: &str) -> Option<u64> {
    list(&found["results"])
        .iter()
        .flat_map(|r| list(&r[hash]))
        .find(|p| p["status"] == "completed")
        .and_then(|p| p["pullRequestId"].as_u64())
}

async fn read_detail(repo_path: &str, host: Host, cred: Option<Credential>, id: u64) -> Result<PrDetail, String> {
    match host {
        Host::GitHub { owner, repo } => {
            let data = github_query(&owner, &repo, json!({ "n": id }), GITHUB_DETAIL, cred.as_ref()).await?;
            let pr = &data["pullRequest"];
            if !pr.is_object() {
                return Err("PR が見つかりません".into());
            }
            let files: Vec<LvFile> = list(&pr["files"]["nodes"])
                .iter()
                .map(|f| LvFile {
                    path: text(&f["path"]),
                    status: match f["changeType"].as_str() {
                        Some("ADDED") => "A",
                        Some("DELETED") => "D",
                        Some("RENAMED") => "R",
                        Some("COPIED") => "C",
                        _ => "M",
                    }
                    .into(),
                    additions: number(&f["additions"]),
                    deletions: number(&f["deletions"]),
                })
                .collect();
            Ok(PrDetail {
                pr: github_pr(pr, ""),
                body: text(&pr["body"]),
                files_total: number(&pr["files"]["totalCount"]).unwrap_or(files.len() as u32),
                files,
                commits: number(&pr["commits"]["totalCount"]),
                checks: Some(github_checks(&pr["commits"])),
                notes: Vec::new(),
            })
        }
        Host::Azure { base, project, repo } => {
            let auth = cred.as_ref().map(azure_auth);
            let api = format!("{base}/{project}/_apis/git/repositories/{repo}");
            let pr_url = format!("{api}/pullRequests/{id}");
            // 一覧の説明文は途中で切れるため、1 件取得のほうを使う
            let pr = request(&format!("{api}/pullrequests/{id}?api-version=7.1"), auth.as_deref(), None).await?;
            let mut detail = PrDetail { pr: azure_pr(&pr, &base, &project, &repo, ""), body: text(&pr["description"]), ..Default::default() };
            match azure_changes(repo_path, &pr_url, auth.as_deref()).await {
                Ok((files, counted)) => {
                    detail.files_total = files.len() as u32;
                    detail.files = files;
                    if !counted {
                        detail.notes.push("行数は、このブランチを Fetch すると表示できます".into());
                    }
                }
                Err(e) => detail.notes.push(format!("変更ファイル: {e}")),
            }
            match request(&format!("{pr_url}/commits?$top=250&api-version=7.1"), auth.as_deref(), None).await {
                Ok(v) => detail.commits = Some(list(&v["value"]).len() as u32),
                Err(e) => detail.notes.push(format!("コミット数: {e}")),
            }
            let project_id = text(&pr["repository"]["project"]["id"]);
            detail.checks = azure_pr_checks(api, format!("{base}/{project}"), project_id, id, auth).await.map(|(checks, _)| checks);
            Ok(detail)
        }
    }
}

/// Azure DevOps は行数を返さないため、コミットが手元にあれば Git で数える。戻り値の bool は行数があるか
async fn azure_changes(repo_path: &str, pr_url: &str, auth: Option<&str>) -> Result<(Vec<LvFile>, bool), String> {
    let iterations = request(&format!("{pr_url}/iterations?api-version=7.1"), auth, None).await?;
    let last = list(&iterations["value"]).iter().max_by_key(|i| i["id"].as_u64()).ok_or("更新の履歴がありません")?;
    let from = text(&last["commonRefCommit"]["commitId"]);
    let to = text(&last["sourceRefCommit"]["commitId"]);
    let is_hash = |h: &str| h.len() >= 40 && h.bytes().all(|b| b.is_ascii_hexdigit());
    if is_hash(&from) && is_hash(&to) {
        let have = |h: String| async move { run_git(repo_path, &["cat-file", "-e", &format!("{h}^{{commit}}")]).await.is_ok() };
        if have(from.clone()).await && have(to.clone()).await {
            if let Ok(files) = lv_revision_files(repo_path.to_string(), from, Some(to)).await {
                return Ok((files, true));
            }
        }
    }
    let id = last["id"].as_u64().unwrap_or(1);
    let changes = request(&format!("{pr_url}/iterations/{id}/changes?$top=500&$compareTo=0&api-version=7.1"), auth, None).await?;
    let files = azure_files(&changes);
    let counted = files.is_empty();
    Ok((files, counted))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn azure(base: &str, project: &str, repo: &str) -> Option<Host> {
        Some(Host::Azure { base: base.into(), project: project.into(), repo: repo.into() })
    }

    #[test]
    fn finds_the_service_from_remote_urls() {
        let gh = Some(Host::GitHub { owner: "o".into(), repo: "r.x".into() });
        for url in ["https://github.com/o/r.x.git", "https://me@github.com/o/r.x", "git@github.com:o/r.x.git", "ssh://git@github.com/o/r.x.git"] {
            assert_eq!(host_of(url), gh, "{url}");
        }
        let az = azure("https://dev.azure.com/org", "My%20Proj", "repo");
        for url in ["https://org@dev.azure.com/org/My%20Proj/_git/repo", "git@ssh.dev.azure.com:v3/org/My%20Proj/repo", "https://dev.azure.com/org/My Proj/_git/repo"] {
            assert_eq!(host_of(url), az, "{url}");
        }
        assert_eq!(host_of("https://dev.azure.com/org/_git/repo"), azure("https://dev.azure.com/org", "repo", "repo"));
        assert_eq!(host_of("https://org.visualstudio.com/DefaultCollection/p/_git/repo"), azure("https://org.visualstudio.com", "p", "repo"));
        assert_eq!(host_of("https://org.visualstudio.com/_git/repo"), azure("https://org.visualstudio.com", "repo", "repo"));
        for url in [
            "https://gitlab.com/o/r.git",
            "https://github.com.evil.example/o/r",
            "https://dev.azure.com.evil.example/o/p/_git/r",
            "https://evil.example?.visualstudio.com/_git/r",
            "https://evil.example#.visualstudio.com/_git/r",
            "https://evil.example?@github.com/o/r",
            "C:/repo",
            "https://github.com/o",
            "",
        ] {
            assert_eq!(host_of(url), None, "{url}");
        }
    }

    #[test]
    fn config_values_cannot_add_curl_options() {
        let conf = curl_config("https://x/\"\noutput = \"a", Some(&bearer("t\"\nurl = \"http://evil")), Some("{\"a\":\"b\\n\"}"));
        assert_eq!(conf.lines().count(), 6);
        assert!(conf.contains(r#"url = "https://x/\"\noutput = \"a""#));
        assert!(conf.contains(r#"data-raw = "{\"a\":\"b\\n\"}""#));
        let cred = |p: &str| Credential { username: "u:x".into(), password: p.into() };
        assert_eq!(azure_auth(&cred("pat")), "user = \"ux:pat\"");
        assert!(azure_auth(&cred("eyJa.b.c")).contains("Bearer eyJa.b.c"));
    }

    #[test]
    fn sign_in_pages_are_not_treated_as_empty_results() {
        assert!(read_response("200", "{\"value\":[]}", false).is_ok());
        for status in ["200", "203", "302", "401"] {
            assert!(read_response(status, "<html>", false).unwrap_err().contains("サインインが必要"));
            assert!(read_response(status, "", true).unwrap_err().contains("保存済みの資格情報"));
        }
        assert!(read_response("404", "{}", true).unwrap_err().contains("権限"));
        assert!(github_data(json!({"data": {"repository": null}, "errors": [{"type": "NOT_FOUND"}]})).is_err());
    }

    #[test]
    fn reads_github_prs_and_checks() {
        let run = |s: &str, c: Value| json!({"__typename": "CheckRun", "name": "n", "status": s, "conclusion": c});
        let mut v = json!({
            "number": 7, "title": "t", "author": null, "headRefName": "f", "baseRefName": "main", "mergeable": "CONFLICTING", "reviewDecision": "CHANGES_REQUESTED",
            "commits": {"totalCount": 3, "nodes": [{"commit": {"statusCheckRollup": {"state": "FAILURE", "contexts": {"totalCount": 5, "nodes": [
                run("COMPLETED", json!("SUCCESS")), run("COMPLETED", json!("SKIPPED")), run("IN_PROGRESS", Value::Null), run("COMPLETED", json!("TIMED_OUT")),
                {"__typename": "StatusContext", "context": "ci", "state": "SUCCESS"}]}}}}]}
        });
        v["viewerDidAuthor"] = json!(true);
        v["mergeStateStatus"] = json!("BEHIND");
        v["reviewRequests"] = json!({"nodes": [{"requestedReviewer": {}}, {"requestedReviewer": {"login": "me"}}]});
        let pr = github_pr(&v, "me");
        assert_eq!((pr.mine, pr.review_requested, pr.merge_state.as_str()), (true, true, "behind"));
        assert!(!github_pr(&v, "other").review_requested && !github_pr(&v, "").review_requested);
        let c = pr.checks.unwrap();
        assert_eq!((c.total, c.passed, c.failed, c.pending, c.partial), (4, 2, 1, 1, false));
        assert_eq!((pr.author.as_str(), pr.review.as_str(), pr.conflict, pr.commits), ("ghost", "changes", true, Some(3)));
        // 途中までしか読めず、読めた範囲は成功だけの場合
        v["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"] = json!({"totalCount": 80, "nodes": [run("COMPLETED", json!("SUCCESS"))]});
        let c = github_pr(&v, "").checks.unwrap();
        assert_eq!((c.failed, c.partial), (1, true));
        v["commits"]["nodes"][0]["commit"]["statusCheckRollup"] = Value::Null;
        assert_eq!(github_pr(&v, "").checks.unwrap().total, 0);
    }

    #[test]
    fn reads_azure_prs_checks_and_files() {
        let pr = |reviewers: Value| {
            azure_pr(
                &json!({"pullRequestId": 5, "title": "t", "sourceRefName": "refs/heads/feature/a", "targetRefName": "refs/heads/main", "mergeStatus": "conflicts", "createdBy": {"id": "u1"}, "reviewers": reviewers}),
                "https://dev.azure.com/o", "p", "r", "u1",
            )
        };
        let p = pr(json!([{"vote": 10}, {"vote": 0, "isRequired": true}]));
        assert_eq!((p.source.as_str(), p.review.as_str(), p.conflict), ("feature/a", "waiting", true));
        assert_eq!(p.url, "https://dev.azure.com/o/p/_git/r/pullrequest/5");
        assert_eq!(pr(json!([{"vote": 10}, {"vote": 0}])).review, "approved");
        assert_eq!(pr(json!([{"vote": 10}, {"vote": -5}])).review, "changes");
        assert_eq!(pr(json!([])).review, "");
        assert!(pr(json!([])).mine);
        assert!(pr(json!([{"id": "u1", "vote": 0}])).review_requested);
        assert!(!pr(json!([{"id": "u1", "vote": 5}, {"id": "u2", "vote": 0}])).review_requested);

        let policy = |id: &str, status: &str| json!({"status": status, "configuration": {"isEnabled": true, "type": {"id": id, "displayName": "Build"}, "settings": {"displayName": "CI"}}});
        let (c, blocked) = azure_checks(
            &json!({"value": [policy("0609b952-1397-4640-95ec-e00a01b2c241", "approved"), policy("x", "running"), policy("x", "notApplicable"), policy("fa4e907d-c16b-4a4c-9dfa-4906e5d171dd", "rejected")]}),
            &json!({"value": [{"id": 1, "state": "failed", "context": {"genre": "g", "name": "n"}}, {"id": 2, "state": "succeeded", "context": {"genre": "g", "name": "n"}}]}),
        );
        assert_eq!((c.total, c.passed, c.failed, c.pending), (3, 2, 0, 1));
        assert!(blocked, "レビューの人数が足りない");

        let files = azure_files(&json!({"changeEntries": [
            {"changeType": "add", "item": {"path": "/a.txt"}}, {"changeType": "edit, rename", "item": {"path": "/b.txt"}},
            {"changeType": "delete", "item": {}, "originalPath": "/c.txt"}, {"changeType": "edit", "item": {"path": "/d", "isFolder": true}}]}));
        assert_eq!(files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect::<Vec<_>>(), [("a.txt", "A"), ("b.txt", "R"), ("c.txt", "D")]);
    }

    #[test]
    fn finds_the_pr_that_created_a_commit() {
        let repo = json!({"object": {"associatedPullRequests": {"nodes": [{"number": 3, "mergeCommit": {"oid": "bbb"}}, {"number": 4, "mergeCommit": null}, {"number": 5, "mergeCommit": {"oid": "aaa"}}]}}});
        assert_eq!(github_merged_by(&repo, "aaa"), Some(5));
        assert_eq!(github_merged_by(&repo, "ccc"), None);
        assert_eq!(github_merged_by(&json!({"object": null}), "aaa"), None);
        // 開いている PR の仮のマージコミットは対象にしない
        let found = json!({"results": [{"aaa": [{"pullRequestId": 1, "status": "active"}, {"pullRequestId": 2, "status": "completed"}]}]});
        assert_eq!(azure_merged_by(&found, "aaa"), Some(2));
        assert_eq!(azure_merged_by(&json!({"results": [{}]}), "aaa"), None);
        assert!(read_response("201", "{}", false).is_ok());
        let merged = github_pr(&json!({"state": "MERGED", "closedAt": "t", "mergeCommit": {"oid": "aaa"}}), "");
        assert_eq!((merged.state.as_str(), merged.closed_at.as_str(), merged.merge_commit.as_str()), ("merged", "t", "aaa"));
        assert_eq!(azure_pr(&json!({"status": "completed"}), "", "", "", "").state, "merged");
    }

    /// 実際のサービスへの接続確認。SIDEGIT_PR_REPO にリポジトリのパスを入れ、--ignored を付けて手動で実行する
    #[test]
    #[ignore]
    fn reads_a_real_service() {
        let repo = std::env::var("SIDEGIT_PR_REPO").expect("SIDEGIT_PR_REPO");
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            if let Ok(hash) = std::env::var("SIDEGIT_PR_COMMIT") {
                let d = pr_for_commit(repo.clone(), hash).await.unwrap().expect("PR");
                println!("merged #{} {} {} {} body={} files={} checks={:?} notes={:?}", d.pr.id, d.pr.title, d.pr.state, d.pr.closed_at, d.body.len(), d.files.len(), d.checks.map(|c| (c.passed, c.failed, c.pending)), d.notes);
                return;
            }
            let found = pr_list(repo.clone()).await.unwrap();
            println!("{} total={} more={} knows_me={}", found.provider, found.total, found.more, found.knows_me);
            for p in found.prs.iter().take(3) {
                let c = p.checks.as_ref().map(|c| (c.passed, c.failed, c.pending, c.total));
                println!("#{} {} [{} -> {}] review={:?} checks={c:?} {}", p.id, p.title, p.source, p.target, p.review, p.url);
            }
            if let Some(p) = found.prs.first() {
                match pr_detail(repo, p.id).await {
                    Ok(d) => println!("detail files={}/{} commits={:?} checks={} notes={:?}", d.files.len(), d.files_total, d.commits, d.checks.is_some(), d.notes),
                    Err(e) => println!("detail error: {e}"),
                }
            }
        });
    }
}
