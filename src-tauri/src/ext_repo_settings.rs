// Feature module: repository local settings (user.name/email, remotes, credential username & reset)
use crate::git::run_git;
use serde::{Deserialize, Serialize};
use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedRemoteUrl {
    pub provider: String,             // "github" | "azure" | "other"
    pub protocol: String,             // "https" | "http" | "ssh" | "other"
    pub host: Option<String>,         // e.g. "github.com", "dev.azure.com"
    pub path: Option<String>,         // e.g. "owner/repo.git", "org/proj/_git/repo"
    pub credential_key: Option<String>, // e.g. "https://github.com", "https://dev.azure.com/org"
    pub url_username: Option<String>, // e.g. "yt3trees" in https://yt3trees@github.com/...
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub name: String,
    pub url: String,
    pub provider: String,
    pub protocol: String,
    pub credential_key: Option<String>,
    pub credential_username: Option<String>,
    pub effective_credential_username: Option<String>,
    pub url_username: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSettings {
    pub local_user_name: Option<String>,
    pub local_user_email: Option<String>,
    pub effective_user_name: Option<String>,
    pub effective_user_email: Option<String>,
    pub credential_helper: Option<String>,
    pub fallback_credential_helper: Option<String>,
    pub remotes: Vec<RemoteEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUpdate {
    pub name: String,
    pub url: String,
    pub credential_username: Option<String>,
}

fn classify_provider(host: &str) -> &'static str {
    let h = host.to_ascii_lowercase();
    if h == "github.com" || h.ends_with(".github.com") {
        "github"
    } else if h == "dev.azure.com"
        || h.ends_with(".visualstudio.com")
        || h == "ssh.dev.azure.com"
        || h.ends_with(".ssh.visualstudio.com")
    {
        "azure"
    } else {
        "other"
    }
}

fn is_valid_host_port(host_port: &str) -> bool {
    if host_port.is_empty() || host_port.contains(['\r', '\n', '\0']) {
        return false;
    }
    let (host, port) = match host_port.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (host_port, None),
    };
    if let Some(p) = port {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    !host.is_empty()
        && !host.starts_with('.')
        && !host.ends_with('.')
        && !host.starts_with('-')
        && !host.ends_with('-')
        && !host.contains("..")
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

fn reject_line_breaks(label: &str, value: &str) -> Result<(), String> {
    if value.contains(['\r', '\n', '\0']) {
        return Err(format!("{label} に改行や制御文字は使用できません"));
    }
    Ok(())
}

/// HTTPS / HTTP / SSH リモート URL を解析してプロバイダや credential キーを返す。
pub(crate) fn parse_remote_url(raw: &str) -> ParsedRemoteUrl {
    let trimmed = raw.trim();
    if trimmed.contains(['\r', '\n', '\0']) {
        return ParsedRemoteUrl {
            provider: "other".to_string(),
            protocol: "other".to_string(),
            host: None,
            path: None,
            credential_key: None,
            url_username: None,
        };
    }

    if let Some((scheme, rest)) = trimmed
        .strip_prefix("https://")
        .map(|r| ("https", r))
        .or_else(|| trimmed.strip_prefix("http://").map(|r| ("http", r)))
    {
        let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..auth_end];
        let after_auth = &rest[auth_end..];
        let path_part = after_auth
            .strip_prefix('/')
            .map(|p| p.split(['?', '#']).next().unwrap_or(p).trim_start_matches('/'));
        let (url_username, host_port) = match authority.rsplit_once('@') {
            Some((u, h)) => {
                let user = u.split(':').next().unwrap_or("").trim();
                let user_opt = if user.is_empty() {
                    None
                } else {
                    Some(user.to_string())
                };
                (user_opt, h)
            }
            None => (None, authority),
        };
        if !is_valid_host_port(host_port) {
            return ParsedRemoteUrl {
                provider: "other".to_string(),
                protocol: scheme.to_string(),
                host: None,
                path: None,
                credential_key: None,
                url_username: None,
            };
        }
        let host_only = host_port
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let provider = classify_provider(&host_only).to_string();
        let path = path_part
            .map(|p| p.trim_end_matches('/').to_string())
            .filter(|p| !p.is_empty());

        let credential_key = if host_only == "dev.azure.com" {
            // Azure DevOps は useHttpPath=true が既定のため、組織名込みのキーにする
            if let Some(org) = path.as_deref().and_then(|p| p.split('/').next()).filter(|s| !s.is_empty()) {
                Some(format!("{}://{}/{}", scheme, host_port, org))
            } else {
                Some(format!("{}://{}", scheme, host_port))
            }
        } else {
            Some(format!("{}://{}", scheme, host_port))
        };

        return ParsedRemoteUrl {
            provider,
            protocol: scheme.to_string(),
            host: Some(host_port.to_string()),
            path,
            credential_key,
            url_username,
        };
    }

    if let Some(rest) = trimmed.strip_prefix("ssh://") {
        let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..auth_end];
        let after_auth = &rest[auth_end..];
        let path_part = after_auth
            .strip_prefix('/')
            .map(|p| p.split(['?', '#']).next().unwrap_or(p).to_string());
        let (url_username, host_port) = match authority.rsplit_once('@') {
            Some((u, h)) => (
                Some(u.to_string()).filter(|s| !s.is_empty()),
                h,
            ),
            None => (None, authority),
        };
        if !is_valid_host_port(host_port) {
            return ParsedRemoteUrl {
                provider: "other".to_string(),
                protocol: "ssh".to_string(),
                host: None,
                path: None,
                credential_key: None,
                url_username: None,
            };
        }
        let host_only = host_port
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        return ParsedRemoteUrl {
            provider: classify_provider(&host_only).to_string(),
            protocol: "ssh".to_string(),
            host: Some(host_port.to_string()),
            path: path_part,
            credential_key: None,
            url_username,
        };
    }

    // SCP-like SSH: git@github.com:owner/repo.git or org@vs-ssh.visualstudio.com:v3/...
    if let Some((left, right)) = trimmed.split_once(':') {
        if !left.contains('/') && !left.contains('\\') && !right.is_empty() {
            let (url_username, host) = match left.rsplit_once('@') {
                Some((u, h)) => (Some(u.to_string()).filter(|s| !s.is_empty()), h),
                None => (None, left),
            };
            let host_trimmed = host.trim();
            if !is_valid_host_port(host_trimmed) {
                return ParsedRemoteUrl {
                    provider: "other".to_string(),
                    protocol: "ssh".to_string(),
                    host: None,
                    path: None,
                    credential_key: None,
                    url_username: None,
                };
            }
            let host_lc = host_trimmed.to_ascii_lowercase();
            let provider = if host_lc.ends_with(".visualstudio.com") || host_lc == "ssh.dev.azure.com" {
                "azure".to_string()
            } else {
                classify_provider(&host_lc).to_string()
            };
            return ParsedRemoteUrl {
                provider,
                protocol: "ssh".to_string(),
                host: Some(host_trimmed.to_string()),
                path: Some(right.to_string()),
                credential_key: None,
                url_username,
            };
        }
    }

    ParsedRemoteUrl {
        provider: "other".to_string(),
        protocol: "other".to_string(),
        host: None,
        path: None,
        credential_key: None,
        url_username: None,
    }
}

/// HTTPS / HTTP URL から埋め込みの `user@` を取り除く。
/// Git は URL に `user@` があると `credential.<url>.username` より URL 側を優先するため、
/// `credential.<url>.username` を設定した際に競合しないよう正規化するために使う。
pub(crate) fn strip_https_userinfo(url: &str) -> String {
    let trimmed = url.trim();
    for scheme in ["https://", "http://"] {
        if let Some(rest) = trimmed.strip_prefix(scheme) {
            let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            let (authority, suffix) = (&rest[..auth_end], &rest[auth_end..]);
            if let Some((_, host_port)) = authority.rsplit_once('@') {
                if !host_port.is_empty() {
                    return format!("{}{}{}", scheme, host_port, suffix);
                }
            }
            return trimmed.to_string();
        }
    }
    trimmed.to_string()
}

pub(crate) fn is_gh_credential_helper(helper: &str) -> bool {
    let lower = helper.to_ascii_lowercase();
    lower.contains("gh") && lower.contains("git-credential")
}

async fn fallback_non_gh_credential_helper(repo_path: &str) -> Option<String> {
    run_git(repo_path, &["config", "--get-all", "credential.helper"])
        .await
        .ok()
        .and_then(|s| {
            s.lines()
                .map(str::trim)
                .filter(|l| !l.is_empty() && !is_gh_credential_helper(l))
                .last()
                .map(|l| l.to_string())
        })
}

async fn effective_credential_helper_for_url(repo_path: &str, url: &str) -> Option<String> {
    run_git(repo_path, &["config", "--get-urlmatch", "--", "credential.helper", url])
        .await
        .ok()
        .and_then(|s| {
            s.lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .last()
                .map(|l| l.to_string())
        })
}

async fn git_config_get(repo_path: &str, local_only: bool, key: &str) -> Option<String> {
    let args: Vec<&str> = if local_only {
        vec!["config", "--local", "--get", "--", key]
    } else {
        vec!["config", "--get", "--", key]
    };
    run_git(repo_path, &args)
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

async fn git_config_set_or_unset_local(
    repo_path: &str,
    key: &str,
    value: Option<&str>,
) -> Result<(), String> {
    let cleaned = value.map(str::trim).filter(|s| !s.is_empty());
    if let Some(v) = cleaned {
        reject_line_breaks("設定値", v)?;
        run_git(repo_path, &["config", "--local", "--", key, v]).await?;
    } else {
        // 既に未設定なら exit code 5 が返るので無視する
        let _ = run_git(repo_path, &["config", "--local", "--unset-all", "--", key]).await;
    }
    Ok(())
}

pub(crate) async fn list_remotes(repo_path: &str) -> Vec<(String, String)> {
    let names_out = run_git(repo_path, &["remote"]).await.unwrap_or_default();
    let mut list = Vec::new();
    for line in names_out.lines() {
        let name = line.trim();
        if name.is_empty() {
            continue;
        }
        let url = run_git(repo_path, &["remote", "get-url", "--", name])
            .await
            .unwrap_or_default()
            .trim()
            .to_string();
        list.push((name.to_string(), url));
    }
    list
}

#[tauri::command]
pub async fn repo_get_settings(repo_path: String) -> Result<RepoSettings, String> {
    let local_user_name = git_config_get(&repo_path, true, "user.name").await;
    let local_user_email = git_config_get(&repo_path, true, "user.email").await;
    let effective_user_name = git_config_get(&repo_path, false, "user.name").await;
    let effective_user_email = git_config_get(&repo_path, false, "user.email").await;

    // 有効な credential.helper の最後の値を取得 (Git は最後に設定された helper を優先)
    let mut credential_helper = run_git(&repo_path, &["config", "--get-all", "credential.helper"])
        .await
        .ok()
        .and_then(|s| {
            s.lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .last()
                .map(|l| l.to_string())
        });
    let fallback_credential_helper = fallback_non_gh_credential_helper(&repo_path).await;

    let raw_remotes = list_remotes(&repo_path).await;
    let mut remotes = Vec::with_capacity(raw_remotes.len());

    for (name, url) in raw_remotes {
        let parsed = parse_remote_url(&url);
        let (credential_username, effective_credential_username) =
            if let Some(ref key) = parsed.credential_key {
                let cfg_key = format!("credential.{}.username", key);
                let local_u = git_config_get(&repo_path, true, &cfg_key).await;
                let eff_u = git_config_get(&repo_path, false, &cfg_key).await;

                // gh auth setup-git は credential.https://github.com.helper のようにホスト単位で設定するため、
                // リモート URL に実際に適用される helper も確認する。
                if let Some(url_helper) = effective_credential_helper_for_url(&repo_path, key).await {
                    if is_gh_credential_helper(&url_helper) {
                        credential_helper = Some(url_helper);
                    }
                }
                (local_u, eff_u)
            } else {
                (None, None)
            };

        remotes.push(RemoteEntry {
            name,
            url,
            provider: parsed.provider,
            protocol: parsed.protocol,
            credential_key: parsed.credential_key,
            credential_username,
            effective_credential_username,
            url_username: parsed.url_username,
        });
    }

    Ok(RepoSettings {
        local_user_name,
        local_user_email,
        effective_user_name,
        effective_user_email,
        credential_helper,
        fallback_credential_helper,
        remotes,
    })
}

#[tauri::command]
pub async fn repo_save_settings(
    repo_path: String,
    user_name: Option<String>,
    user_email: Option<String>,
    remote_updates: Vec<RemoteUpdate>,
) -> Result<RepoSettings, String> {
    git_config_set_or_unset_local(&repo_path, "user.name", user_name.as_deref()).await?;
    git_config_set_or_unset_local(&repo_path, "user.email", user_email.as_deref()).await?;

    for upd in remote_updates {
        let remote_name = upd.name.trim();
        if remote_name.is_empty() || remote_name.starts_with('-') {
            return Err(format!("不正なリモート名です: {}", remote_name));
        }

        let current_url = run_git(&repo_path, &["remote", "get-url", "--", remote_name])
            .await
            .unwrap_or_default()
            .trim()
            .to_string();

        let mut next_url = upd.url.trim().to_string();
        if next_url.is_empty() {
            return Err(format!("リモート {} の URL を入力してください", remote_name));
        }
        reject_line_breaks("リモート URL", &next_url)?;
        if next_url.starts_with('-') {
            return Err(format!("不正なリモート URL です: {}", next_url));
        }

        let cred_user = upd
            .credential_username
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        // credential.<key>.username を指定した場合、URL 側に古い user@ が残っていると
        // URL 側が優先されてしまうため、HTTPS URL の user@ を取り除いて競合を防ぐ。
        if cred_user.is_some() {
            let stripped = strip_https_userinfo(&next_url);
            if stripped != next_url {
                next_url = stripped;
            }
        }

        if next_url != current_url {
            run_git(&repo_path, &["remote", "set-url", "--", remote_name, &next_url]).await?;
        }

        let parsed_new = parse_remote_url(&next_url);
        let parsed_old = parse_remote_url(&current_url);

        // 旧キーと新キーが異なる場合は旧キーのローカル username / helper も掃除する
        if let (Some(old_k), Some(new_k)) = (&parsed_old.credential_key, &parsed_new.credential_key) {
            if old_k != new_k {
                let old_cfg = format!("credential.{}.username", old_k);
                let _ = run_git(&repo_path, &["config", "--local", "--unset-all", "--", &old_cfg]).await;
                let old_helper_cfg = format!("credential.{}.helper", old_k);
                let _ = run_git(&repo_path, &["config", "--local", "--unset-all", "--", &old_helper_cfg]).await;
            }
        }

        if let Some(key) = parsed_new.credential_key {
            let cfg_key = format!("credential.{}.username", key);
            git_config_set_or_unset_local(&repo_path, &cfg_key, cred_user).await?;

            let helper_cfg = format!("credential.{}.helper", key);
            if cred_user.is_some() {
                // グローバル側で gh auth git-credential がホスト指定で設定されていると、
                // credential.<key>.username による複数アカウント切替が効かず Push が失敗する。
                // 非 gh の credential.helper (manager-core 等) が利用できる場合はローカルで上書きする。
                if let Some(eff_helper) = effective_credential_helper_for_url(&repo_path, &key).await {
                    if is_gh_credential_helper(&eff_helper) {
                        if let Some(fallback) = fallback_non_gh_credential_helper(&repo_path).await {
                            let _ = run_git(&repo_path, &["config", "--local", "--unset-all", "--", &helper_cfg]).await;
                            run_git(&repo_path, &["config", "--local", "--add", "--", &helper_cfg, ""]).await?;
                            run_git(&repo_path, &["config", "--local", "--add", "--", &helper_cfg, &fallback]).await?;
                        }
                    }
                }
            } else {
                // ローカル固定を解除した場合は、SideGit が設定したローカル helper 上書きも解除してグローバルに戻す
                let _ = run_git(&repo_path, &["config", "--local", "--unset-all", "--", &helper_cfg]).await;
            }
        }
    }

    repo_get_settings(repo_path).await
}

/// `git credential reject` を実行して、指定リモート (ホスト・パス・ユーザー名) の
/// 保存済み認証キャッシュ (Windows 資格情報マネージャー等) を削除する。
#[tauri::command]
pub async fn repo_clear_credential(
    repo_path: String,
    remote_url: String,
    username: Option<String>,
) -> Result<String, String> {
    reject_line_breaks("リモート URL", &remote_url)?;
    let parsed = parse_remote_url(&remote_url);
    if parsed.protocol != "https" && parsed.protocol != "http" {
        return Err("HTTPS/HTTP リモートのみ認証キャッシュのリセットに対応しています".to_string());
    }
    let host = parsed
        .host
        .ok_or_else(|| "リモート URL からホスト名を取得できませんでした".to_string())?;
    reject_line_breaks("ホスト名", &host)?;

    let mut payload = format!("protocol={}\nhost={}\n", parsed.protocol, host);
    if let Some(ref path) = parsed.path {
        reject_line_breaks("パス", path)?;
        payload.push_str(&format!("path={}\n", path));
    }
    if let Some(u) = username.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        reject_line_breaks("ユーザー名", u)?;
        payload.push_str(&format!("username={}\n", u));
    } else if let Some(ref u) = parsed.url_username {
        reject_line_breaks("ユーザー名", u)?;
        payload.push_str(&format!("username={}\n", u));
    }
    payload.push('\n');

    let mut cmd = Command::new("git");
    cmd.args(["credential", "reject"])
        .current_dir(&repo_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0");

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("git credential reject の起動に失敗しました: {}", e))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(payload.as_bytes())
            .await
            .map_err(|e| format!("資格情報データの送信に失敗しました: {}", e))?;
        let _ = stdin.shutdown().await;
    }

    let output = child
        .wait_with_output()
        .await
        .map_err(|e| format!("git credential reject の実行に失敗しました: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "認証キャッシュのリセットに失敗しました".to_string()
        } else {
            stderr
        });
    }

    Ok(format!(
        "{} の保存済み認証情報をリセットしました。次回の Push / Pull 時に再ログインが求められます。",
        host
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_github_https_urls() {
        let p = parse_remote_url("https://github.com/yt3trees/DecisionStudio.git");
        assert_eq!(p.provider, "github");
        assert_eq!(p.protocol, "https");
        assert_eq!(p.host.as_deref(), Some("github.com"));
        assert_eq!(p.path.as_deref(), Some("yt3trees/DecisionStudio.git"));
        assert_eq!(p.credential_key.as_deref(), Some("https://github.com"));
        assert_eq!(p.url_username, None);

        let p2 = parse_remote_url("https://yt3trees@github.com/yt3trees/DecisionStudio.git");
        assert_eq!(p2.provider, "github");
        assert_eq!(p2.credential_key.as_deref(), Some("https://github.com"));
        assert_eq!(p2.url_username.as_deref(), Some("yt3trees"));
    }

    #[test]
    fn parse_azure_devops_urls() {
        let p = parse_remote_url("https://myorg@dev.azure.com/myorg/myproj/_git/myrepo");
        assert_eq!(p.provider, "azure");
        assert_eq!(p.protocol, "https");
        assert_eq!(p.host.as_deref(), Some("dev.azure.com"));
        assert_eq!(p.credential_key.as_deref(), Some("https://dev.azure.com/myorg"));
        assert_eq!(p.url_username.as_deref(), Some("myorg"));

        let p2 = parse_remote_url("https://dev.azure.com/myorg/myproj/_git/myrepo");
        assert_eq!(p2.provider, "azure");
        assert_eq!(p2.credential_key.as_deref(), Some("https://dev.azure.com/myorg"));
        assert_eq!(p2.url_username, None);

        let p3 = parse_remote_url("https://myorg.visualstudio.com/myproj/_git/myrepo");
        assert_eq!(p3.provider, "azure");
        assert_eq!(p3.credential_key.as_deref(), Some("https://myorg.visualstudio.com"));
    }

    #[test]
    fn parse_ssh_urls() {
        let p = parse_remote_url("git@github.com:yt3trees/sidegit.git");
        assert_eq!(p.provider, "github");
        assert_eq!(p.protocol, "ssh");
        assert_eq!(p.credential_key, None);

        let p2 = parse_remote_url("git@ssh.dev.azure.com:v3/myorg/myproj/myrepo");
        assert_eq!(p2.provider, "azure");
        assert_eq!(p2.protocol, "ssh");
        assert_eq!(p2.credential_key, None);
    }

    #[test]
    fn strip_userinfo_from_https() {
        assert_eq!(
            strip_https_userinfo("https://yt3trees@github.com/yt3trees/DecisionStudio.git"),
            "https://github.com/yt3trees/DecisionStudio.git"
        );
        assert_eq!(
            strip_https_userinfo("https://myorg@dev.azure.com/myorg/proj/_git/repo"),
            "https://dev.azure.com/myorg/proj/_git/repo"
        );
        assert_eq!(
            strip_https_userinfo("https://github.com/yt3trees/sidegit.git"),
            "https://github.com/yt3trees/sidegit.git"
        );
        assert_eq!(
            strip_https_userinfo("git@github.com:yt3trees/sidegit.git"),
            "git@github.com:yt3trees/sidegit.git"
        );
    }

    #[test]
    fn detect_gh_credential_helper() {
        assert!(is_gh_credential_helper("!'C:\\Program Files\\GitHub CLI\\gh.exe' auth git-credential"));
        assert!(is_gh_credential_helper("!/usr/bin/gh auth git-credential"));
        assert!(!is_gh_credential_helper("manager-core"));
        assert!(!is_gh_credential_helper("manager"));
        assert!(!is_gh_credential_helper(""));
    }

    #[test]
    fn parse_remote_url_separates_query_and_fragment_from_host() {
        let q = parse_remote_url("https://evil.example?.visualstudio.com/_git/r");
        assert_eq!(q.provider, "other");
        assert_eq!(q.host.as_deref(), Some("evil.example"));
        assert_eq!(q.path, None);

        let f = parse_remote_url("https://evil.example#.visualstudio.com/_git/r");
        assert_eq!(f.provider, "other");
        assert_eq!(f.host.as_deref(), Some("evil.example"));
        assert_eq!(f.path, None);

        let nl = parse_remote_url("https://github.com/o/r\nhost=evil.example");
        assert_eq!(nl.host, None);
    }

    #[test]
    fn clear_credential_rejects_newlines() {
        tauri::async_runtime::block_on(async {
            assert!(repo_clear_credential(
                ".".into(),
                "https://github.com/org/repo.git".into(),
                Some("alice\nhost=evil.example".into()),
            )
            .await
            .is_err());
            assert!(repo_clear_credential(
                ".".into(),
                "https://github.com/org/repo.git\r\nhost=evil.example".into(),
                None,
            )
            .await
            .is_err());
        });
    }
}
