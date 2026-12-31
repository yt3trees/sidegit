// Feature module: 自動アップデート
// GitHub Releases の署名付き update.json を確認し、sidegit.exe をダウンロードして差し替える。
// 差し替えは今の exe のコピーを --apply-update で起動して行う。新しい exe が起動できなければ元に戻す。
// 通信は OS 標準の curl、署名の検証は純 Rust の p256 を使い、Windows と macOS の両方で動作させる
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;

// リリース用のワークフローだけが設定する。手元のビルドでは未設定なので自動アップデートは無効になる
const PUBLIC_KEY: Option<&str> = option_env!("SIDEGIT_UPDATE_PUBLIC_KEY");
const BUILD: Option<&str> = option_env!("SIDEGIT_BUILD_NUMBER");
const VERSION: Option<&str> = option_env!("SIDEGIT_VERSION");
const CHANNEL: Option<&str> = option_env!("SIDEGIT_CHANNEL");

const RELEASES: &str = "https://github.com/yt3trees/sidegit/releases";
const MAX_EXE_BYTES: u64 = 200 * 1024 * 1024;
const FIRST_CHECK: Duration = Duration::from_secs(20);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// 更新直後の初回起動はウイルススキャンで遅くなることがあるため長めに待つ
const HEALTH_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Manifest {
    schema: u32,
    /// 画面に出す名前 (v0.2.0 / Latest #12 (abc1234))
    version: String,
    channel: String,
    /// GitHub Actions の実行番号。両チャンネル共通で、新旧の比較に使う
    build: u64,
    tag: String,
    size: u64,
    sha256: String,
    #[serde(default)]
    asset: Option<String>,
    #[serde(default)]
    notes: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Settings {
    channel: Option<String>,
    apply_on_exit: bool,
    /// 適用に失敗した版。自動では再試行しない
    failed_build: u64,
}

#[derive(Default)]
struct Inner {
    phase: &'static str, // "" | checking | downloading | latest | ready | error
    message: String,
    /// ダウンロードと検証が済んだ版
    ready: Option<Manifest>,
    /// 起動時に一度だけ知らせる更新の結果
    notice: Option<Notice>,
    launching: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct Notice {
    ok: bool,
    text: String,
}

#[derive(Default)]
pub struct UpdateState {
    inner: Mutex<Inner>,
    /// 確認と適用を同時に行わない
    gate: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    enabled: bool,
    version: String,
    channel: String,
    apply_on_exit: bool,
    phase: String,
    message: String,
    next_version: Option<String>,
    notes: Option<String>,
    notice: Option<Notice>,
}

fn enabled() -> bool {
    cfg!(any(windows, target_os = "macos")) && PUBLIC_KEY.is_some() && current_build() > 0
}

fn current_build() -> u64 {
    BUILD.and_then(|b| b.parse().ok()).unwrap_or(0)
}

fn current_version(app: &AppHandle) -> String {
    VERSION.map(str::to_string).unwrap_or_else(|| format!("v{} (ローカルビルド)", app.package_info().version))
}

// ---------------------------------------------------------------- 設定
fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("update.json"))
}

fn load_settings(app: &AppHandle) -> Settings {
    settings_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_settings(app: &AppHandle, s: &Settings) -> Result<(), String> {
    let path = settings_path(app).ok_or("設定ファイルの保存先を取得できませんでした")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| format!("アップデートの設定を保存できませんでした: {e}"))
}

impl Settings {
    /// 未設定なら、今の版と同じチャンネルを使う
    fn channel(&self) -> &str {
        self.channel.as_deref().or(CHANNEL).unwrap_or("stable")
    }
}

fn work_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("updates");
    std::fs::create_dir_all(&dir).map_err(|e| format!("更新用のフォルダを作成できませんでした: {e}"))?;
    Ok(dir)
}

fn staged_path(dir: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        dir.join("staged.app.tar.gz")
    } else {
        dir.join("staged.exe")
    }
}

fn default_asset_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "SideGit-macos-universal.app.tar.gz"
    } else {
        "sidegit.exe"
    }
}

fn manifest_names() -> (&'static str, &'static str) {
    if cfg!(target_os = "macos") {
        ("update-macos.json", "update-macos.json.sig")
    } else {
        ("update.json", "update.json.sig")
    }
}

fn valid_asset_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && !name.starts_with('-')
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn resolve_app_bundle(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()? != "Contents" {
        return None;
    }
    let bundle = contents_dir.parent()?;
    let name = bundle.file_name()?.to_str()?;
    if !name.ends_with(".app") || name == ".app" {
        return None;
    }
    Some(bundle.to_path_buf())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn app_bundle_executable(bundle: &Path, exe_name: &std::ffi::OsStr) -> PathBuf {
    bundle.join("Contents").join("MacOS").join(exe_name)
}

fn updater_bin_name() -> &'static str {
    if cfg!(unix) {
        "updater"
    } else {
        "updater.exe"
    }
}

// ---------------------------------------------------------------- 検証
fn decode_hex(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if s.len() % 2 != 0 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

/// ECDSA P-256 + SHA-256。公開鍵は X||Y、署名は r||s (どちらも64バイトの16進数)
fn verify_signature(data: &[u8], signature: &str, public_key: &str) -> bool {
    verify_signature_p256(data, signature, public_key)
}

fn verify_signature_p256(data: &[u8], signature: &str, public_key: &str) -> bool {
    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::{Signature, VerifyingKey};
    let (Some(key), Some(sig)) = (decode_hex(public_key), decode_hex(signature)) else { return false };
    if key.len() != 64 || sig.len() != 64 {
        return false;
    }
    let mut sec1 = [0u8; 65];
    sec1[0] = 0x04;
    sec1[1..].copy_from_slice(&key);
    let (Ok(verifying_key), Ok(sig)) = (VerifyingKey::from_sec1_bytes(&sec1), Signature::from_slice(&sig)) else {
        return false;
    };
    verifying_key.verify(data, &sig).is_ok()
}

fn read_manifest(bytes: &[u8], signature: &str, public_key: &str, channel: &str) -> Result<Manifest, String> {
    if !verify_signature(bytes, signature, public_key) {
        return Err("更新情報の署名を検証できませんでした".into());
    }
    let m: Manifest = serde_json::from_slice(bytes).map_err(|e| format!("更新情報を読み取れませんでした: {e}"))?;
    let tag_ok = match channel {
        "latest" => m.tag == "latest",
        _ => m.tag.starts_with('v') && m.tag.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
    };
    let asset_ok = m.asset.as_deref().is_none_or(valid_asset_name);
    if m.schema != 1 || m.channel != channel || !tag_ok || !asset_ok || m.size == 0 || m.size > MAX_EXE_BYTES || m.sha256.len() != 64 {
        return Err("更新情報の内容が正しくありません".into());
    }
    Ok(m)
}

fn file_matches(path: &Path, sha256: &str) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else { return false };
    let mut hasher = Sha256::new();
    if std::io::copy(&mut file, &mut HashWriter(&mut hasher)).is_err() {
        return false;
    }
    decode_hex(sha256).is_some_and(|want| want == hasher.finalize().as_slice())
}

struct HashWriter<'a>(&'a mut Sha256);

impl std::io::Write for HashWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// ---------------------------------------------------------------- 通信
/// 配布ファイルは別ホストへ転送されるためリダイレクトを追う。資格情報は送らない
async fn curl(url: &str, max_bytes: u64, max_secs: u32, output: Option<&Path>) -> Result<Vec<u8>, String> {
    let system = std::env::var("SystemRoot").map(|r| format!("{r}\\System32\\curl.exe")).unwrap_or_default();
    let exe = if Path::new(&system).is_file() { system } else { "curl".into() };
    let mut cmd = tokio::process::Command::new(exe);
    cmd.args(["-q", "-sSfL", "--proto", "=https", "--proto-redir", "=https", "--max-redirs", "5", "-A", "SideGit"])
        .args(["--connect-timeout", "15", "--max-time", &max_secs.to_string(), "--max-filesize", &max_bytes.to_string()]);
    if let Some(path) = output {
        cmd.arg("-o").arg(path);
    }
    cmd.arg(url).stdin(std::process::Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let out = cmd.output().await.map_err(|e| format!("curl を実行できませんでした: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(if err.contains("error: 404") {
            "このチャンネルのアップデートはまだ公開されていません".into()
        } else {
            format!("更新サーバーから取得できませんでした: {}", err.trim())
        });
    }
    if out.stdout.len() as u64 > max_bytes {
        return Err("更新情報が大きすぎます".into());
    }
    Ok(out.stdout)
}

async fn fetch_manifest(channel: &str, public_key: &str) -> Result<Manifest, String> {
    let base = match channel {
        "latest" => format!("{RELEASES}/download/latest"),
        _ => format!("{RELEASES}/latest/download"),
    };
    let (manifest_name, sig_name) = manifest_names();
    let bytes = curl(&format!("{base}/{manifest_name}"), 256 * 1024, 30, None).await?;
    let sig = curl(&format!("{base}/{sig_name}"), 4096, 30, None).await?;
    read_manifest(&bytes, &String::from_utf8_lossy(&sig), public_key, channel)
}

async fn download(m: &Manifest, dir: &Path) -> Result<(), String> {
    let staged = staged_path(dir);
    if file_matches(&staged, &m.sha256) {
        return Ok(()); // 前回の起動中にダウンロード済み
    }
    let asset = m.asset.as_deref().unwrap_or(default_asset_name());
    if !valid_asset_name(asset) {
        return Err("更新情報のファイル名が正しくありません".into());
    }
    let part = dir.join("staged.part");
    let result = async {
        curl(&format!("{RELEASES}/download/{}/{asset}", m.tag), m.size, 900, Some(&part)).await?;
        if !file_matches(&part, &m.sha256) {
            return Err("ダウンロードしたファイルが更新情報と一致しません。時間をおいて再試行してください".to_string());
        }
        std::fs::rename(&part, &staged).map_err(|e| format!("更新ファイルを保存できませんでした: {e}"))
    }
    .await;
    let _ = std::fs::remove_file(&part);
    result
}

// ---------------------------------------------------------------- 確認
fn status(app: &AppHandle) -> UpdateStatus {
    let settings = load_settings(app);
    let state = app.state::<UpdateState>();
    let inner = state.inner.lock().unwrap();
    UpdateStatus {
        enabled: enabled(),
        version: current_version(app),
        channel: settings.channel().to_string(),
        apply_on_exit: settings.apply_on_exit,
        phase: inner.phase.to_string(),
        message: inner.message.clone(),
        next_version: inner.ready.as_ref().map(|m| m.version.clone()),
        notes: inner.ready.as_ref().map(|m| m.notes.clone()),
        notice: inner.notice.clone(),
    }
}

fn set_phase(app: &AppHandle, phase: &'static str, message: impl Into<String>) {
    {
        let state = app.state::<UpdateState>();
        let mut inner = state.inner.lock().unwrap();
        inner.phase = phase;
        inner.message = message.into();
    }
    let _ = app.emit_to("main", "update-changed", status(app));
}

async fn check(app: &AppHandle, manual: bool) {
    let Some(public_key) = PUBLIC_KEY.filter(|_| enabled()) else { return };
    let state = app.state::<UpdateState>();
    let Ok(_gate) = state.gate.try_lock() else { return };
    let settings = load_settings(app);
    // 無効のときも、手動の確認では今の版のチャンネルを見る
    let channel = match settings.channel() {
        "off" if manual => CHANNEL.unwrap_or("stable"),
        "off" => return,
        c => c,
    };
    set_phase(app, "checking", "更新を確認しています…");
    let result = async {
        let m = fetch_manifest(channel, public_key).await?;
        if m.build <= current_build() || (!manual && m.build == settings.failed_build) {
            return Ok(None);
        }
        set_phase(app, "downloading", format!("{} をダウンロードしています…", m.version));
        download(&m, &work_dir(app)?).await?;
        Ok::<_, String>(Some(m))
    }
    .await;
    match result {
        Ok(Some(m)) => {
            let version = m.version.clone();
            let is_new = state.inner.lock().unwrap().ready.replace(m.clone()).as_ref() != Some(&m);
            set_phase(app, "ready", "");
            if is_new && !manual {
                let _ = app
                    .notification()
                    .builder()
                    .title("SideGit のアップデート")
                    .body(format!("{version} の準備ができました。メニューの「アップデート」から適用できます"))
                    .show();
            }
        }
        Ok(None) => {
            state.inner.lock().unwrap().ready = None;
            set_phase(app, "latest", "最新のバージョンです");
        }
        // 前に準備できた版があれば、そのまま適用できるようにしておく
        Err(e) => {
            let ready = state.inner.lock().unwrap().ready.is_some();
            set_phase(app, if ready { "ready" } else { "error" }, e);
        }
    }
}

#[tauri::command]
pub fn update_status(app: AppHandle) -> UpdateStatus {
    status(&app)
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateStatus, String> {
    check(&app, true).await;
    Ok(status(&app))
}

#[tauri::command]
pub async fn update_configure(app: AppHandle, channel: String, apply_on_exit: bool) -> Result<UpdateStatus, String> {
    if !["off", "stable", "latest"].contains(&channel.as_str()) {
        return Err(format!("不明なチャンネルです: {channel}"));
    }
    let mut settings = load_settings(&app);
    let changed = settings.channel() != channel;
    let state = app.state::<UpdateState>();
    // 確認中に変えると、前のチャンネルの版が後から準備完了になってしまう
    let _gate = if changed { Some(state.gate.try_lock().map_err(|_| "更新の確認が終わってから変更してください")?) } else { None };
    settings.channel = Some(channel);
    settings.apply_on_exit = apply_on_exit;
    save_settings(&app, &settings)?;
    if changed {
        state.inner.lock().unwrap().ready = None;
        set_phase(&app, "", "");
    }
    Ok(status(&app))
}

#[tauri::command]
pub fn update_open_notes(state: State<'_, UpdateState>) -> Result<(), String> {
    let tag = state.inner.lock().unwrap().ready.as_ref().map(|m| m.tag.clone());
    let url = tag.map(|t| format!("{RELEASES}/tag/{t}")).unwrap_or_else(|| RELEASES.to_string());
    #[cfg(target_os = "macos")]
    {
        return crate::mac_native::open_url(&url).map_err(|e| format!("ページを開けませんでした: {e}"));
    }
    #[cfg(windows)]
    {
        return std::process::Command::new("explorer")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("ページを開けませんでした: {e}"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("ページを開けませんでした: {e}"))
    }
}

// ---------------------------------------------------------------- 適用 (アプリ側)
#[tauri::command]
pub async fn update_apply(app: AppHandle, state: State<'_, UpdateState>) -> Result<(), String> {
    let _gate = state.gate.try_lock().map_err(|_| "更新の確認が終わってから再試行してください")?;
    if crate::transfer_job::active() {
        return Err("Pull / Fetch / Push などの終了を待ってから更新してください".into());
    }
    launch_updater(&app, true)?;
    crate::save_window_state_now(&app);
    app.exit(0);
    Ok(())
}

/// アプリの終了直前に呼ぶ。設定が有効で準備済みの版があれば、終了後に差し替える
pub fn apply_on_exit(app: &AppHandle) {
    let state = app.state::<UpdateState>();
    let settings = load_settings(app);
    if !settings.apply_on_exit || settings.channel() == "off" {
        return;
    }
    let Ok(_gate) = state.gate.try_lock() else { return };
    if state.inner.lock().unwrap().ready.is_some() {
        let _ = launch_updater(app, false);
    };
}

fn launch_updater(app: &AppHandle, relaunch: bool) -> Result<(), String> {
    let state = app.state::<UpdateState>();
    let mut inner = state.inner.lock().unwrap();
    let m = inner.ready.clone().ok_or("適用できるアップデートがありません")?;
    if inner.launching {
        return Ok(());
    }
    let dir = work_dir(app)?;
    let target = std::env::current_exe().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    if resolve_app_bundle(&target).is_none() {
        return Err("自動アップデートは .app バンドルから起動した場合のみ利用できます".into());
    }
    let updater = dir.join(updater_bin_name());
    // 新しい exe が壊れていても復元できるよう、差し替えは動作中の版のコピーに任せる
    std::fs::copy(&target, &updater).map_err(|e| format!("更新プログラムを準備できませんでした: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&updater)
            .map_err(|e| format!("更新プログラムの権限を取得できませんでした: {e}"))?
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&updater, perms)
            .map_err(|e| format!("更新プログラムに実行権限を付けられませんでした: {e}"))?;
    }
    std::process::Command::new(&updater)
        .arg("--apply-update")
        .arg(std::process::id().to_string())
        .arg(&target)
        .arg(staged_path(&dir))
        .arg(&m.sha256)
        .arg(m.build.to_string())
        .arg(if relaunch { "1" } else { "0" })
        .current_dir(&dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("更新プログラムを起動できませんでした: {e}"))?;
    inner.launching = true;
    Ok(())
}

/// 起動時の後始末と定期確認を始める
pub fn start(app: &AppHandle) {
    let args: Vec<String> = std::env::args().collect();
    let notice = match args.get(1).map(String::as_str) {
        Some("--updated") => Some(Notice { ok: true, text: format!("{} に更新しました", current_version(app)) }),
        Some("--update-failed") => {
            let mut settings = load_settings(app);
            settings.failed_build = args.get(2).and_then(|b| b.parse().ok()).unwrap_or(0);
            let _ = save_settings(app, &settings);
            let reason = args.get(3).map(String::as_str).unwrap_or_default();
            Some(Notice { ok: false, text: format!("更新できなかったため元のバージョンに戻しました: {reason}") })
        }
        _ => None,
    };
    // 更新直後は更新プログラムが起動確認の途中なので、復元用のファイルに触れない
    if notice.is_none() {
        if let Ok(exe) = std::env::current_exe() {
            #[cfg(target_os = "macos")]
            if let Some(bundle) = resolve_app_bundle(&exe) {
                let _ = std::fs::remove_dir_all(backup_path(&bundle));
            }
            #[cfg(not(target_os = "macos"))]
            let _ = std::fs::remove_file(backup_path(&exe));
        }
        if let Ok(dir) = work_dir(app) {
            let _ = std::fs::remove_file(dir.join(updater_bin_name()));
        }
    }
    app.state::<UpdateState>().inner.lock().unwrap().notice = notice;
    if !enabled() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            check(&app, false).await;
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

/// 画面の準備ができたことを、起動を見守っている更新プログラムへ知らせる
pub fn signal_healthy() {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_some_and(|a| a == "--updated") {
        if let Some(path) = args.next() {
            let _ = std::fs::write(path, "ok");
        }
    }
}

// ---------------------------------------------------------------- 適用 (更新プログラム側)
/// --apply-update で起動されたときだけ差し替えを行い true を返す。二重起動の判定より先に呼ぶ
pub fn run_updater() -> bool {
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    if args.first().is_none_or(|a| a != "--apply-update") {
        return false;
    }
    let [_, pid, target, staged, sha256, build, relaunch] = args.as_slice() else { return true };
    let pid = pid.to_string_lossy().parse().unwrap_or(0);
    let (target, staged) = (Path::new(target), Path::new(staged));
    let dir = staged.parent().unwrap_or(Path::new("."));
    let relaunch = relaunch == "1";
    let result = apply(pid, target, staged, &sha256.to_string_lossy(), relaunch, dir, HEALTH_TIMEOUT);
    log(dir, &format!("build {}: {}", build.to_string_lossy(), result.as_ref().map_or_else(|e| e.as_str(), |_| "更新しました")));
    match result {
        Ok(()) => {
            let _ = std::fs::remove_file(staged);
        }
        Err(e) if relaunch => {
            if let Err(e) = std::process::Command::new(target).arg("--update-failed").arg(build).arg(e).spawn() {
                log(dir, &format!("元のバージョンを起動できませんでした: {e}"));
            }
        }
        Err(_) => {}
    }
    true
}

fn log(dir: &Path, message: &str) {
    use std::io::Write;
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("updater.log")) {
        let _ = writeln!(f, "[{secs}] {message}");
    }
}

fn backup_path(target: &Path) -> PathBuf {
    let mut name = target.as_os_str().to_owned();
    name.push(".bak");
    name.into()
}

#[cfg(not(target_os = "macos"))]
fn apply(pid: u32, target: &Path, staged: &Path, sha256: &str, relaunch: bool, dir: &Path, timeout: Duration) -> Result<(), String> {
    if !wait_for_exit(pid, Duration::from_secs(30)) {
        return Err("SideGit が終了しませんでした".into());
    }
    let backup = backup_path(target);
    replace(target, staged, &backup, sha256)?;
    if !relaunch {
        return Ok(()); // 起動確認はできないため、復元用の exe は次の起動まで残す
    }
    if let Err(e) = start_and_confirm(target, &dir.join("health.ok"), timeout) {
        // 終了直後は exe がロックされていることがある
        return match retry(|| std::fs::rename(&backup, target)) {
            Ok(()) => Err(e),
            Err(r) => Err(format!("{e}。元の exe にも戻せませんでした ({}): {r}", backup.display())),
        };
    }
    let _ = std::fs::remove_file(&backup);
    Ok(())
}

#[cfg(target_os = "macos")]
fn apply(pid: u32, target: &Path, staged: &Path, sha256: &str, relaunch: bool, dir: &Path, timeout: Duration) -> Result<(), String> {
    if !wait_for_exit(pid, Duration::from_secs(30)) {
        return Err("SideGit が終了しませんでした".into());
    }
    let bundle = resolve_app_bundle(target).ok_or("自動アップデートは .app バンドルから起動した場合のみ利用できます")?;
    let exe_name = target.file_name().ok_or("実行ファイル名を取得できませんでした")?;
    let backup = backup_path(&bundle);
    let extract_dir = dir.join("extract");
    let result = (|| {
        replace_app_bundle(&bundle, exe_name, staged, &backup, &extract_dir, sha256)?;
        if !relaunch {
            return Ok(()); // 起動確認はできないため、復元用の .app は次の起動まで残す
        }
        let relaunch_exe = app_bundle_executable(&bundle, exe_name);
        if let Err(e) = start_and_confirm(&relaunch_exe, &dir.join("health.ok"), timeout) {
            let _ = std::fs::remove_dir_all(&bundle);
            return match retry(|| std::fs::rename(&backup, &bundle)) {
                Ok(()) => Err(e),
                Err(r) => Err(format!("{e}。元のアプリにも戻せませんでした ({}): {r}", backup.display())),
            };
        }
        let _ = std::fs::remove_dir_all(&backup);
        Ok(())
    })();
    let _ = std::fs::remove_dir_all(&extract_dir);
    result
}

#[cfg(target_os = "macos")]
fn replace_app_bundle(
    bundle: &Path,
    exe_name: &std::ffi::OsStr,
    staged: &Path,
    backup: &Path,
    extract_dir: &Path,
    sha256: &str,
) -> Result<(), String> {
    if !file_matches(staged, sha256) {
        return Err("更新ファイルが壊れています".into());
    }
    let _ = std::fs::remove_dir_all(extract_dir);
    std::fs::create_dir_all(extract_dir).map_err(|e| format!("展開用フォルダを作成できませんでした: {e}"))?;
    let tar_status = std::process::Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg(staged)
        .arg("-C")
        .arg(extract_dir)
        .status()
        .map_err(|e| format!("アーカイブを展開できませんでした: {e}"))?;
    if !tar_status.success() {
        return Err("更新アーカイブの展開に失敗しました".into());
    }
    let extracted_app = find_single_app_bundle(extract_dir, exe_name)?;
    let _ = std::fs::remove_dir_all(backup);
    retry(|| std::fs::rename(bundle, backup))
        .map_err(|e| format!("アプリを差し替えられませんでした。/Applications などの書き込み権限を確認してください: {e}"))?;
    if let Err(e) = place_app_bundle(&extracted_app, bundle) {
        let _ = std::fs::remove_dir_all(bundle);
        return match retry(|| std::fs::rename(backup, bundle)) {
            Ok(()) => Err(format!("新しいアプリを配置できませんでした: {e}")),
            Err(r) => Err(format!("新しいアプリを配置できず ({e})、元のアプリにも戻せませんでした ({}): {r}", backup.display())),
        };
    }
    let _ = std::process::Command::new("xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(bundle)
        .status();
    Ok(())
}

#[cfg(target_os = "macos")]
fn find_single_app_bundle(extract_dir: &Path, exe_name: &std::ffi::OsStr) -> Result<PathBuf, String> {
    let mut apps = Vec::new();
    let entries = std::fs::read_dir(extract_dir).map_err(|e| format!("展開結果を確認できませんでした: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let is_visible_app = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| !n.starts_with('.') && n.ends_with(".app") && n != ".app");
        if path.is_dir() && is_visible_app {
            apps.push(path);
        }
    }
    if apps.len() != 1 {
        return Err(format!("更新アーカイブ内の .app バンドル数が不正です ({})", apps.len()));
    }
    let app = apps.pop().unwrap();
    if !app_bundle_executable(&app, exe_name).is_file() {
        return Err("更新アーカイブ内に実行ファイルが見つかりませんでした".into());
    }
    Ok(app)
}

#[cfg(target_os = "macos")]
fn place_app_bundle(src: &Path, dst: &Path) -> Result<(), String> {
    match std::fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(e) if e.raw_os_error() == Some(libc::EXDEV) => {
            let status = std::process::Command::new("/usr/bin/ditto")
                .arg(src)
                .arg(dst)
                .status()
                .map_err(|e| e.to_string())?;
            if status.success() {
                Ok(())
            } else {
                Err(format!("ditto が失敗しました ({status})"))
            }
        }
        Err(e) => Err(e.to_string()),
    }
}

fn retry(mut f: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match f() {
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(250)),
            r => return r,
        }
    }
}

/// target を backup へ退避して staged を置く。失敗したら target を元に戻す
#[cfg(any(not(target_os = "macos"), test))]
fn replace(target: &Path, staged: &Path, backup: &Path, sha256: &str) -> Result<(), String> {
    if !file_matches(staged, sha256) {
        return Err("更新ファイルが壊れています".into());
    }
    retry(|| std::fs::rename(target, backup))
        .map_err(|e| format!("exe を差し替えられませんでした。フォルダの書き込み権限を確認してください: {e}"))?;
    let placed = std::fs::copy(staged, target).map_err(|e| e.to_string());
    let placed = placed.and_then(|_| if file_matches(target, sha256) { Ok(()) } else { Err("コピーした exe が一致しません".into()) });
    placed.map_err(|e| match retry(|| std::fs::rename(backup, target)) {
        Ok(()) => format!("新しい exe を配置できませんでした: {e}"),
        Err(r) => format!("新しい exe を配置できず ({e})、元の exe にも戻せませんでした ({}): {r}", backup.display()),
    })
}

fn start_and_confirm(target: &Path, health: &Path, timeout: Duration) -> Result<(), String> {
    let _ = std::fs::remove_file(health);
    let mut child = std::process::Command::new(target)
        .arg("--updated")
        .arg(health)
        .current_dir(target.parent().unwrap_or(Path::new(".")))
        .spawn()
        .map_err(|e| format!("新しいバージョンを起動できませんでした: {e}"))?;
    let deadline = Instant::now() + timeout;
    let result = loop {
        // 終了を先に見て、知らせを書いた直後の終了を失敗と誤判定しない
        let exited = child.try_wait().ok().flatten().is_some();
        if health.exists() {
            break Ok(());
        }
        if exited {
            break Err("新しいバージョンが起動直後に終了しました".to_string());
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break Err("新しいバージョンの画面が表示されませんでした".to_string());
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    let _ = std::fs::remove_file(health);
    result
}

#[cfg(windows)]
fn wait_for_exit(pid: u32, timeout: Duration) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    // SAFETY: 取得できたハンドルだけを待ち、最後に閉じる
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return true; // すでに終了している
        }
        let done = WaitForSingleObject(handle, timeout.as_millis() as u32) == WAIT_OBJECT_0;
        CloseHandle(handle);
        done
    }
}

#[cfg(unix)]
fn wait_for_exit(pid: u32, timeout: Duration) -> bool {
    if pid == 0 {
        return true;
    }
    let deadline = Instant::now() + timeout;
    loop {
        // SAFETY: signal 0 はプロセスへシグナルを送らず存在確認だけを行う
        let ret = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if ret == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(not(any(windows, unix)))]
fn wait_for_exit(_: u32, _: Duration) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    // scripts/sign-update.ps1 で作った使い捨ての鍵と署名
    const KEY: &str = "99b529aa87acdc9cc28c5587652554cdf31c56a71f785ec7241af811e9177e1fb8b54a515eb75e5234c54fa61a496f50000fb7f6e37b0150792b03a4d93bee00";
    const MANIFEST: &str = r#"{"schema":1,"version":"v1.2.3","channel":"stable","build":42,"tag":"v1.2.3","size":3,"sha256":"0000000000000000000000000000000000000000000000000000000000000000","notes":"- テスト"}"#;
    const SIG: &str = "7b2579d4f74d1db747be75e43dfd1b90ae8da152a48f2a8ec19d7e14f9a5a67cd5ff3c4dd7ed1994f576c3feb344e890d405654818234076931465c625c90534";

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sidegit_update_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sha(data: &[u8]) -> String {
        Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn accepts_only_the_signed_manifest_of_the_channel() {
        let bytes = MANIFEST.as_bytes();
        assert!(verify_signature_p256(bytes, SIG, KEY));
        let m = read_manifest(bytes, SIG, KEY, "stable").unwrap();
        assert_eq!((m.tag.as_str(), m.build, m.asset, m.notes.as_str()), ("v1.2.3", 42, None, "- テスト"));

        let unsigned = "更新情報の署名を検証できませんでした";
        let tampered = MANIFEST.replace("\"build\":42", "\"build\":43");
        assert_ne!(tampered, MANIFEST);
        assert_eq!(read_manifest(tampered.as_bytes(), SIG, KEY, "stable").unwrap_err(), unsigned);
        assert_eq!(read_manifest(bytes, "", KEY, "stable").unwrap_err(), unsigned);
        assert_eq!(read_manifest(bytes, &"0".repeat(128), KEY, "stable").unwrap_err(), unsigned);
        assert_eq!(read_manifest(bytes, SIG, "", "stable").unwrap_err(), unsigned);
        // 署名が正しくても、別のチャンネルの更新情報は受け付けない
        assert_eq!(read_manifest(bytes, SIG, KEY, "latest").unwrap_err(), "更新情報の内容が正しくありません");
    }

    #[test]
    fn manifest_with_custom_asset() {
        let json = r#"{"schema":1,"version":"v1.2.3","channel":"stable","build":42,"tag":"v1.2.3","size":3,"sha256":"0000000000000000000000000000000000000000000000000000000000000000","asset":"SideGit-macos-universal.app.tar.gz","notes":"- mac"}"#;
        let m: Manifest = serde_json::from_str(json).unwrap();
        assert_eq!(m.asset.as_deref(), Some("SideGit-macos-universal.app.tar.gz"));
        assert!(valid_asset_name(m.asset.as_deref().unwrap()));

        let without_asset: Manifest = serde_json::from_str(MANIFEST).unwrap();
        assert_eq!(without_asset.asset, None);
    }

    #[test]
    fn valid_asset_name_checks() {
        assert!(valid_asset_name("sidegit.exe"));
        assert!(valid_asset_name("SideGit-macos-universal.app.tar.gz"));
        assert!(valid_asset_name("sidegit_v1.2.3.tar.gz"));
        assert!(!valid_asset_name(""));
        assert!(!valid_asset_name(".hidden"));
        assert!(!valid_asset_name("-flag"));
        assert!(!valid_asset_name("a..b"));
        assert!(!valid_asset_name("../sidegit.exe"));
        assert!(!valid_asset_name("sub/sidegit.exe"));
        assert!(!valid_asset_name("sub\\sidegit.exe"));
        assert!(!valid_asset_name("sidegit exe"));
        assert!(!valid_asset_name(&"a".repeat(129)));
        assert!(valid_asset_name(&"a".repeat(128)));
    }

    #[test]
    fn resolve_app_bundle_checks() {
        let exe = Path::new("/Applications/SideGit.app/Contents/MacOS/sidegit");
        let bundle = resolve_app_bundle(exe).unwrap();
        assert_eq!(bundle, Path::new("/Applications/SideGit.app"));
        assert_eq!(
            app_bundle_executable(&bundle, std::ffi::OsStr::new("sidegit")),
            Path::new("/Applications/SideGit.app/Contents/MacOS/sidegit")
        );

        assert_eq!(resolve_app_bundle(Path::new("/Applications/SideGit.app/sidegit")), None);
        assert_eq!(resolve_app_bundle(Path::new("/Applications/NotApp/Contents/MacOS/sidegit")), None);
        assert_eq!(resolve_app_bundle(Path::new("/Applications/.app/Contents/MacOS/sidegit")), None);
        assert_eq!(resolve_app_bundle(Path::new("/usr/local/bin/sidegit")), None);
        assert_eq!(resolve_app_bundle(Path::new("sidegit.exe")), None);
    }

    #[test]
    fn broken_download_keeps_the_current_exe() {
        let dir = temp("broken");
        let (target, staged) = (dir.join("app.exe"), dir.join("staged.exe"));
        std::fs::write(&target, "old").unwrap();
        std::fs::write(&staged, "broken").unwrap();
        assert!(replace(&target, &staged, &backup_path(&target), &sha(b"new")).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_on_exit_keeps_a_backup() {
        let dir = temp("exit");
        #[cfg(not(target_os = "macos"))]
        {
            let (target, staged) = (dir.join("app.exe"), dir.join("staged.exe"));
            std::fs::write(&target, "old").unwrap();
            std::fs::write(&staged, "new").unwrap();
            apply(0, &target, &staged, &sha(b"new"), false, &dir, Duration::ZERO).unwrap();
            assert_eq!(std::fs::read(&target).unwrap(), b"new");
            assert_eq!(std::fs::read(backup_path(&target)).unwrap(), b"old");
        }
        #[cfg(target_os = "macos")]
        {
            let bundle = dir.join("SideGit.app");
            let target = app_bundle_executable(&bundle, std::ffi::OsStr::new("sidegit"));
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(&target, "old").unwrap();

            let src_root = dir.join("src");
            let new_exe = app_bundle_executable(&src_root.join("SideGit.app"), std::ffi::OsStr::new("sidegit"));
            std::fs::create_dir_all(new_exe.parent().unwrap()).unwrap();
            std::fs::write(&new_exe, "new").unwrap();

            let staged = dir.join("staged.app.tar.gz");
            let status = std::process::Command::new("/usr/bin/tar")
                .arg("-czf")
                .arg(&staged)
                .arg("-C")
                .arg(&src_root)
                .arg("SideGit.app")
                .status()
                .unwrap();
            assert!(status.success());
            let staged_sha = sha(&std::fs::read(&staged).unwrap());
            apply(0, &target, &staged, &staged_sha, false, &dir, Duration::ZERO).unwrap();
            assert_eq!(std::fs::read(&target).unwrap(), b"new");
            assert_eq!(std::fs::read(app_bundle_executable(&backup_path(&bundle), std::ffi::OsStr::new("sidegit"))).unwrap(), b"old");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn rolls_back_when_the_new_exe_does_not_start() {
        let dir = temp("rollback");
        let (target, staged) = (dir.join("app.exe"), dir.join("staged.exe"));
        std::fs::write(&target, "old").unwrap();
        // 起動はできるが、画面の準備完了を知らせずに終了する exe
        let hostname = format!("{}\\System32\\hostname.exe", std::env::var("SystemRoot").unwrap());
        for (new, reason) in [(b"not an exe".to_vec(), "起動できません"), (std::fs::read(hostname).unwrap(), "起動直後に終了")] {
            std::fs::write(&staged, &new).unwrap();
            let e = apply(0, &target, &staged, &sha(&new), true, &dir, Duration::from_secs(20)).unwrap_err();
            assert!(e.contains(reason), "{e}");
            assert_eq!(std::fs::read(&target).unwrap(), b"old");
            assert!(!backup_path(&target).exists());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn rolls_back_when_the_new_app_does_not_start() {
        let dir = temp("rollback_macos");
        let bundle = dir.join("SideGit.app");
        let target = app_bundle_executable(&bundle, std::ffi::OsStr::new("sidegit"));
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, "old").unwrap();

        let src_root = dir.join("src");
        let new_exe = app_bundle_executable(&src_root.join("SideGit.app"), std::ffi::OsStr::new("sidegit"));
        std::fs::create_dir_all(new_exe.parent().unwrap()).unwrap();
        let true_bin = if Path::new("/usr/bin/true").exists() { "/usr/bin/true" } else { "/bin/true" };
        // シバンに存在しないインタプリタを指定し、/bin/sh フォールバックではなく spawn 失敗 (ENOENT) を確実に起こす
        for (new, reason) in [
            (b"#!/nonexistent/sidegit-interpreter\n".to_vec(), "起動できません"),
            (std::fs::read(true_bin).unwrap(), "起動直後に終了"),
        ] {
            std::fs::write(&new_exe, &new).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mut perms = std::fs::metadata(&new_exe).unwrap().permissions();
                perms.set_mode(0o755);
                std::fs::set_permissions(&new_exe, perms).unwrap();
            }
            let staged = dir.join("staged.app.tar.gz");
            let status = std::process::Command::new("/usr/bin/tar")
                .arg("-czf")
                .arg(&staged)
                .arg("-C")
                .arg(&src_root)
                .arg("SideGit.app")
                .status()
                .unwrap();
            assert!(status.success());
            let staged_sha = sha(&std::fs::read(&staged).unwrap());
            let e = apply(0, &target, &staged, &staged_sha, true, &dir, Duration::from_secs(20)).unwrap_err();
            assert!(e.contains(reason), "{e}");
            assert_eq!(std::fs::read(&target).unwrap(), b"old");
            assert!(!backup_path(&bundle).exists());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
