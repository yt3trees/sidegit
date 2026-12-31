use std::collections::HashSet;
use std::path::PathBuf;

#[cfg(target_os = "macos")]
use std::path::Path;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const LAUNCH_AGENT_LABEL: &str = "dev.sidegit.app";

/// 既存の PATH、ログインシェルの PATH、追加ディレクトリを順序を保って重複除去し ':' 区切りで結合する。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn merge_path_entries(existing: &str, shell_path: Option<&str>, extras: &[PathBuf]) -> String {
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    let mut push = |entry: &str| {
        let trimmed = entry.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            merged.push(trimmed.to_string());
        }
    };

    for entry in existing.split(':') {
        push(entry);
    }
    if let Some(sp) = shell_path {
        for entry in sp.split(':') {
            push(entry);
        }
    }
    for extra in extras {
        if let Some(s) = extra.to_str() {
            push(s);
        }
    }

    merged.join(":")
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// LaunchAgent 用 plist XML を生成する。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn build_launch_agent_plist(exe_path: &str) -> String {
    let escaped = xml_escape(exe_path);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{escaped}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
"#
    )
}

/// plist XML 内に XML エスケープ済みの実行ファイルパスが `<string>...</string>` として含まれるかを判定する。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn plist_matches_exe(plist: &str, exe_path: &str) -> bool {
    let needle = format!("<string>{}</string>", xml_escape(exe_path));
    plist.contains(&needle)
}

/// macOS の GUI アプリ起動時にログインシェルの PATH と標準ツールパスを取り込む。
#[cfg(target_os = "macos")]
pub fn init_path() {
    let shell_path = read_login_shell_path();
    let existing = std::env::var("PATH").unwrap_or_default();
    let mut extras = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/opt/homebrew/sbin"),
        PathBuf::from("/usr/local/bin"),
    ];
    if let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
        let home = Path::new(&home);
        extras.push(home.join(".local/bin"));
        extras.push(home.join(".cargo/bin"));
    }
    extras.push(PathBuf::from(
        "/Applications/Visual Studio Code.app/Contents/Resources/app/bin",
    ));

    let merged = merge_path_entries(&existing, shell_path.as_deref(), &extras);
    if !merged.is_empty() {
        std::env::set_var("PATH", merged);
    }
}

#[cfg(target_os = "macos")]
fn read_login_shell_path() -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_string());

    let mut child = Command::new(shell)
        .args(["-l", "-c", r#"printf "%s" "$PATH""#])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if stdout.read_to_end(&mut buf).is_ok() {
            let _ = tx.send(buf);
        }
    });

    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let bytes = rx.recv_timeout(Duration::from_millis(200)).ok()?;
                let text = String::from_utf8_lossy(&bytes).trim().to_string();
                return (!text.is_empty()).then_some(text);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
}

#[cfg(target_os = "macos")]
fn launch_agent_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .ok_or("HOME 環境変数が取得できません")?;
    Ok(PathBuf::from(home)
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{LAUNCH_AGENT_LABEL}.plist")))
}

#[cfg(target_os = "macos")]
pub fn get_autostart_enabled() -> Result<bool, String> {
    let path = launch_agent_path()?;
    let content = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("LaunchAgent の読み込みに失敗しました: {e}")),
    };
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_str = exe
        .to_str()
        .ok_or("実行ファイルのパスが UTF-8 ではありません")?;
    Ok(plist_matches_exe(&content, exe_str))
}

#[cfg(target_os = "macos")]
pub fn set_autostart_enabled(enabled: bool) -> Result<bool, String> {
    let path = launch_agent_path()?;
    if enabled {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe_str = exe
            .to_str()
            .ok_or("実行ファイルのパスが UTF-8 ではありません")?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("LaunchAgents フォルダの作成に失敗しました: {e}"))?;
        }
        let plist = build_launch_agent_plist(exe_str);
        std::fs::write(&path, plist)
            .map_err(|e| format!("LaunchAgent の書き込みに失敗しました: {e}"))?;
    } else {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("LaunchAgent の削除に失敗しました: {e}")),
        }
    }
    get_autostart_enabled()
}

/// WKWebView 入力欄で Cmd+C/V/X/A/Z 等を有効にするための macOS 標準アプリケーションメニュー。
#[cfg(target_os = "macos")]
pub fn build_app_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, PredefinedMenuItem, Submenu};

    let app_menu = Submenu::with_items(
        app,
        "SideGit",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "編集",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let window_menu = Submenu::with_items(
        app,
        "ウィンドウ",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    Menu::with_items(app, &[&app_menu, &edit_menu, &window_menu])
}

#[cfg(target_os = "macos")]
pub fn open_folder(path: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn reveal_in_finder(path: &Path) -> Result<(), String> {
    if path.exists() {
        std::process::Command::new("open")
            .arg("-R")
            .arg(path)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    let mut dir = path.parent();
    while let Some(d) = dir {
        if d.is_dir() {
            std::process::Command::new("open")
                .arg(d)
                .spawn()
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        dir = d.parent();
    }
    Err("フォルダが見つかりません".into())
}

#[cfg(target_os = "macos")]
pub fn open_default(path: &Path) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn open_url(url: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(url)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_path_entries_preserves_order_and_deduplicates() {
        let extras = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from(""),
        ];
        let merged = merge_path_entries(
            "/usr/bin::/bin:/opt/homebrew/bin",
            Some("/opt/homebrew/sbin:/usr/bin:/Users/test/.cargo/bin:"),
            &extras,
        );
        assert_eq!(
            merged,
            "/usr/bin:/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/Users/test/.cargo/bin:/usr/local/bin"
        );
        assert_eq!(
            merge_path_entries(":/usr/bin:", None, &[PathBuf::from("/usr/local/bin")]),
            "/usr/bin:/usr/local/bin"
        );
    }

    #[test]
    fn build_launch_agent_plist_escapes_xml_and_sets_keys() {
        let exe = "/Applications/Side & Git <App>'s \"Dir\"/sidegit";
        let plist = build_launch_agent_plist(exe);
        assert!(plist.contains("<string>dev.sidegit.app</string>"));
        assert!(plist.contains("<key>ProgramArguments</key>"));
        assert!(plist.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(plist.contains("<key>ProcessType</key>\n  <string>Interactive</string>"));
        assert!(plist.contains(
            "<string>/Applications/Side &amp; Git &lt;App&gt;&apos;s &quot;Dir&quot;/sidegit</string>"
        ));
    }

    #[test]
    fn plist_matches_exe_checks_escaped_string_element() {
        let exe = "/Applications/A & B <1>/SideGit.app/Contents/MacOS/sidegit";
        let plist = build_launch_agent_plist(exe);
        assert!(plist_matches_exe(&plist, exe));
        assert!(!plist_matches_exe(&plist, "/Applications/A & B <1>/SideGit.app"));
        assert!(!plist_matches_exe(&plist, "/other/path/sidegit"));
    }
}
