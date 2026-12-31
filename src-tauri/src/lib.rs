mod git;
mod ext_ai;
#[cfg(test)]
mod git_workflow_tests;
mod mac_native;
mod transfer_job;
mod ext_hunk;
mod ext_stash;
mod ext_branches;
mod ext_ctxmenu;
mod ext_history;
mod ext_search;
mod ext_dashboard;
mod ext_worktrees;
mod ext_logview;
mod ext_pr;
mod ext_repo_settings;
mod ext_update;

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, WindowEvent};
use tauri_plugin_dialog::DialogExt;

#[cfg(windows)]
mod win_native {
    use std::ffi::c_void;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_CAPTION_COLOR: u32 = 35;
    // COLORREF is 0x00BBGGRR
    const BORDER_DARK_COLORREF: u32 = 0x003D_3630;  // #30363d
    const CAPTION_DARK_COLORREF: u32 = 0x0022_1B16; // #161b22
    const DWMWA_TEXT_COLOR: u32 = 36;
    const CAPTION_TEXT_COLORREF: u32 = 0x00F3_EDE6; // #e6edf3
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    const EVENT_MODIFY_STATE: u32 = 0x0002;
    const INFINITE: u32 = 0xFFFF_FFFF;
    const WAIT_OBJECT_0: u32 = 0;
    const ASFW_ANY: u32 = 0xFFFF_FFFF;

    const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as isize;
    const KEY_READ: u32 = 0x20019;
    const KEY_SET_VALUE: u32 = 0x0002;
    const REG_SZ: u32 = 1;
    const ERROR_SUCCESS: i32 = 0;
    const ERROR_FILE_NOT_FOUND: i32 = 2;

    const SINGLE_INSTANCE_MUTEX: &str = "Local\\SideGit_SingleInstance_Mutex_v1";
    const SHOW_WINDOW_EVENT: &str = "Local\\SideGit_ShowWindow_Event_v1";
    const RUN_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    const RUN_VALUE_NAME: &str = "SideGit";

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowPos(
            hwnd: *mut c_void,
            hwnd_insert_after: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            u_flags: u32,
        ) -> i32;
        fn AllowSetForegroundWindow(dw_process_id: u32) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(
            lp_mutex_attributes: *const c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn GetLastError() -> u32;
        fn CreateEventW(
            lp_event_attributes: *const c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn OpenEventW(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn SetEvent(h_event: *mut c_void) -> i32;
        fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn RegOpenKeyExW(
            h_key: isize,
            lp_sub_key: *const u16,
            ul_options: u32,
            sam_desired: u32,
            phk_result: *mut isize,
        ) -> i32;
        fn RegQueryValueExW(
            h_key: isize,
            lp_value_name: *const u16,
            lp_reserved: *mut u32,
            lp_type: *mut u32,
            lp_data: *mut u8,
            lpcb_data: *mut u32,
        ) -> i32;
        fn RegSetValueExW(
            h_key: isize,
            lp_value_name: *const u16,
            reserved: u32,
            dw_type: u32,
            lp_data: *const u8,
            cb_data: u32,
        ) -> i32;
        fn RegDeleteValueW(h_key: isize, lp_value_name: *const u16) -> i32;
        fn RegCloseKey(h_key: isize) -> i32;
    }

    pub struct SingleInstanceGuard {
        mutex: *mut c_void,
        event: *mut c_void,
    }

    unsafe impl Send for SingleInstanceGuard {}
    unsafe impl Sync for SingleInstanceGuard {}

    impl SingleInstanceGuard {
        pub fn event_raw(&self) -> usize {
            self.event as usize
        }
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.event.is_null() {
                    let _ = CloseHandle(self.event);
                }
                if !self.mutex.is_null() {
                    let _ = CloseHandle(self.mutex);
                }
            }
        }
    }

    /// 既存インスタンスがあればそちらを表示要求して None を返す
    pub fn acquire_single_instance() -> Option<SingleInstanceGuard> {
        let mutex_name = to_wide(SINGLE_INSTANCE_MUTEX);
        let event_name = to_wide(SHOW_WINDOW_EVENT);
        unsafe {
            let mutex = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
            let err = GetLastError();
            if err == ERROR_ALREADY_EXISTS {
                if !mutex.is_null() {
                    let _ = CloseHandle(mutex);
                }
                let _ = AllowSetForegroundWindow(ASFW_ANY);
                let ev = OpenEventW(EVENT_MODIFY_STATE, 0, event_name.as_ptr());
                if !ev.is_null() {
                    let _ = SetEvent(ev);
                    let _ = CloseHandle(ev);
                }
                return None;
            }
            let event = CreateEventW(std::ptr::null(), 0, 0, event_name.as_ptr());
            Some(SingleInstanceGuard { mutex, event })
        }
    }

    pub fn spawn_show_listener(event_raw: usize, on_signal: impl Fn() + Send + 'static) {
        if event_raw == 0 {
            return;
        }
        std::thread::spawn(move || {
            let ev = event_raw as *mut c_void;
            loop {
                let res = unsafe { WaitForSingleObject(ev, INFINITE) };
                if res == WAIT_OBJECT_0 {
                    on_signal();
                } else {
                    break;
                }
            }
        });
    }

    pub fn get_autostart_enabled() -> Result<bool, String> {
        let subkey = to_wide(RUN_SUBKEY);
        let value_name = to_wide(RUN_VALUE_NAME);
        let mut hkey: isize = 0;
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_READ,
                &mut hkey,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(false);
        }
        if status != ERROR_SUCCESS {
            return Err(format!("レジストリの読み取りに失敗しました (code {})", status));
        }

        let mut val_type: u32 = 0;
        let mut byte_len: u32 = 0;
        let q1 = unsafe {
            RegQueryValueExW(
                hkey,
                value_name.as_ptr(),
                std::ptr::null_mut(),
                &mut val_type,
                std::ptr::null_mut(),
                &mut byte_len,
            )
        };
        if q1 == ERROR_FILE_NOT_FOUND {
            unsafe {
                let _ = RegCloseKey(hkey);
            }
            return Ok(false);
        }
        if q1 != ERROR_SUCCESS || byte_len == 0 {
            unsafe {
                let _ = RegCloseKey(hkey);
            }
            return Ok(false);
        }

        let mut buf: Vec<u8> = vec![0u8; byte_len as usize];
        let q2 = unsafe {
            RegQueryValueExW(
                hkey,
                value_name.as_ptr(),
                std::ptr::null_mut(),
                &mut val_type,
                buf.as_mut_ptr(),
                &mut byte_len,
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if q2 != ERROR_SUCCESS {
            return Ok(false);
        }

        let u16s: Vec<u16> = buf
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .take_while(|&w| w != 0)
            .collect();
        let stored = String::from_utf16_lossy(&u16s);
        let stored_trimmed = stored.trim().trim_matches('"');
        let current_exe = std::env::current_exe()
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .to_string();

        Ok(stored_trimmed.eq_ignore_ascii_case(current_exe.trim()))
    }

    pub fn set_autostart_enabled(enabled: bool) -> Result<bool, String> {
        let subkey = to_wide(RUN_SUBKEY);
        let value_name = to_wide(RUN_VALUE_NAME);
        let mut hkey: isize = 0;
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format!("レジストリの書き込み準備に失敗しました (code {})", status));
        }

        let result = if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let cmd = format!("\"{}\"", exe.to_string_lossy());
            let wide = to_wide(&cmd);
            let bytes: Vec<u8> = wide.iter().flat_map(|w| w.to_le_bytes()).collect();
            let s = unsafe {
                RegSetValueExW(
                    hkey,
                    value_name.as_ptr(),
                    0,
                    REG_SZ,
                    bytes.as_ptr(),
                    bytes.len() as u32,
                )
            };
            if s == ERROR_SUCCESS {
                Ok(true)
            } else {
                Err(format!("スタートアップ登録に失敗しました (code {})", s))
            }
        } else {
            let s = unsafe { RegDeleteValueW(hkey, value_name.as_ptr()) };
            if s == ERROR_SUCCESS || s == ERROR_FILE_NOT_FOUND {
                Ok(false)
            } else {
                Err(format!("スタートアップ解除に失敗しました (code {})", s))
            }
        };

        unsafe {
            let _ = RegCloseKey(hkey);
        }
        result
    }

    pub fn disable_accent_border(hwnd: *mut c_void) {
        let border = BORDER_DARK_COLORREF;
        let caption = CAPTION_DARK_COLORREF;
        let text = CAPTION_TEXT_COLORREF;
        unsafe {
            // タイトルバー付きのウィンドウ (ログ画面) でも、アクセントカラーではなくアプリの配色にする
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TEXT_COLOR,
                &text as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                &border as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_CAPTION_COLOR,
                &caption as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }

    pub fn set_dock_chrome(hwnd: *mut c_void, docked: bool) {
        const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
        const DWMWCP_DEFAULT: u32 = 0;
        const DWMWCP_DONOTROUND: u32 = 1;
        const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;
        let corner = if docked { DWMWCP_DONOTROUND } else { DWMWCP_DEFAULT };
        let border = if docked { DWMWA_COLOR_NONE } else { BORDER_DARK_COLORREF };
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                &border as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }

    pub fn set_bounds_atomic(hwnd: *mut c_void, x: i32, y: i32, w: i32, h: i32) {
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                x,
                y,
                w,
                h,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }
}

fn apply_physical_bounds(window: &WebviewWindow, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
    let pw = w.max(1) as i32;
    let ph = h.max(1) as i32;

    #[cfg(windows)]
    {
        if let Ok(hwnd) = window.hwnd() {
            win_native::set_bounds_atomic(hwnd.0, x, y, pw, ph);
            return Ok(());
        }
    }

    window
        .set_size(tauri::PhysicalSize::new(w.max(1), h.max(1)))
        .map_err(|e| e.to_string())?;
    window
        .set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn apply_bounds(window: &WebviewWindow, x: f64, y: f64, w: f64, h: f64, scale: f64) -> Result<(), String> {
    let px = (x * scale).round() as i32;
    let py = (y * scale).round() as i32;
    let pw = (w * scale).round().max(1.0) as u32;
    let ph = (h * scale).round().max(1.0) as u32;
    apply_physical_bounds(window, px, py, pw, ph)
}

/// x/y/width/height は通常表示 (ドック解除時) の物理座標。
/// docked のときは dock_edge / dock_y (物理座標) からエッジタブを復元する。
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
struct SavedWindowState {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    #[serde(default)]
    docked: bool,
    #[serde(default)]
    dock_edge: Option<String>,
    #[serde(default)]
    dock_y: Option<i32>,
}

/// エッジタブ (流線形のふくらみ) の論理サイズ
const DOCK_W: f64 = 46.0;
const DOCK_H: f64 = 168.0;

struct WindowPersistState {
    latest: Mutex<Option<SavedWindowState>>,
    save_seq: AtomicU64,
}

struct TrayState {
    autostart_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct PersistedAppState {
    #[serde(default)]
    repos: Option<Vec<String>>,
    #[serde(default)]
    settings: Option<serde_json::Value>,
    #[serde(default)]
    account_presets: Option<serde_json::Value>,
}

#[derive(Default)]
struct AppPersistState {
    lock: Mutex<()>,
}

fn app_state_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("app-state.json"))
}

fn read_app_state_from_path(path: &std::path::Path) -> PersistedAppState {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return PersistedAppState::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn write_app_state_to_path(path: &std::path::Path, st: &PersistedAppState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("設定ディレクトリを作成できませんでした: {}", e))?;
    }
    let json = serde_json::to_string_pretty(st)
        .map_err(|e| format!("設定のシリアライズに失敗しました: {}", e))?;
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, &json).is_ok() && std::fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }
    let _ = std::fs::remove_file(&tmp);
    std::fs::write(path, &json).map_err(|e| format!("設定ファイルを書き込めませんでした: {}", e))
}

fn merge_and_write_app_state(
    path: &std::path::Path,
    repos: Option<Vec<String>>,
    settings: Option<serde_json::Value>,
    account_presets: Option<serde_json::Value>,
) -> Result<PersistedAppState, String> {
    let mut current = read_app_state_from_path(path);
    if let Some(r) = repos {
        current.repos = Some(r);
    }
    if let Some(s) = settings {
        current.settings = Some(s);
    }
    if let Some(p) = account_presets {
        current.account_presets = Some(p);
    }
    write_app_state_to_path(path, &current)?;
    Ok(current)
}

#[tauri::command]
fn load_app_state(app: AppHandle, persist: State<'_, AppPersistState>) -> PersistedAppState {
    let _guard = persist.lock.lock();
    let Some(path) = app_state_path(&app) else {
        return PersistedAppState::default();
    };
    read_app_state_from_path(&path)
}

#[tauri::command]
fn save_app_state(
    app: AppHandle,
    persist: State<'_, AppPersistState>,
    repos: Option<Vec<String>>,
    settings: Option<serde_json::Value>,
    account_presets: Option<serde_json::Value>,
) -> Result<(), String> {
    let _guard = persist.lock.lock().map_err(|e| e.to_string())?;
    let path = app_state_path(&app)
        .ok_or_else(|| "設定ファイルの保存先を取得できませんでした".to_string())?;
    merge_and_write_app_state(&path, repos, settings, account_presets)?;
    Ok(())
}

fn window_state_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("window-state.json"))
}

fn load_window_state(app: &AppHandle) -> Option<SavedWindowState> {
    let path = window_state_path(app)?;
    let raw = std::fs::read_to_string(path).ok()?;
    let st: SavedWindowState = serde_json::from_str(&raw).ok()?;
    if st.width < 200 || st.height < 200 || st.x < -30000 || st.y < -30000 {
        return None;
    }
    Some(st)
}

fn write_window_state(app: &AppHandle, st: SavedWindowState) {
    let Some(path) = window_state_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&st) {
        let _ = std::fs::write(path, json);
    }
}

fn save_window_state_now(app: &AppHandle) {
    if let Some(persist) = app.try_state::<WindowPersistState>() {
        if let Ok(guard) = persist.latest.lock() {
            if let Some(st) = guard.clone() {
                write_window_state(app, st);
            }
        }
    }
}

fn schedule_window_state_save(app: &AppHandle, st: SavedWindowState) {
    let Some(persist) = app.try_state::<WindowPersistState>() else {
        return;
    };
    if let Ok(mut guard) = persist.latest.lock() {
        *guard = Some(st.clone());
    }
    let seq = persist.save_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(350)).await;
        if let Some(p) = app_clone.try_state::<WindowPersistState>() {
            if p.save_seq.load(Ordering::SeqCst) == seq {
                write_window_state(&app_clone, st);
            }
        }
    });
}

/// latest を書き換えて即座に保存する (保留中のデバウンス保存は無効化する)
fn commit_window_state(app: &AppHandle, update: impl FnOnce(&mut SavedWindowState)) {
    let Some(persist) = app.try_state::<WindowPersistState>() else {
        return;
    };
    let snapshot = {
        let Ok(mut guard) = persist.latest.lock() else {
            return;
        };
        let mut st = guard.clone().unwrap_or_default();
        update(&mut st);
        *guard = Some(st.clone());
        st
    };
    persist.save_seq.fetch_add(1, Ordering::SeqCst);
    write_window_state(app, snapshot);
}

fn is_visible_on_any_monitor(window: &WebviewWindow, st: &SavedWindowState) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    let wx1 = st.x;
    let wy1 = st.y;
    let wx2 = st.x.saturating_add(st.width as i32);
    let wy2 = st.y.saturating_add(st.height as i32);

    monitors.iter().any(|m| {
        let mp = m.position();
        let ms = m.size();
        let mx1 = mp.x;
        let my1 = mp.y;
        let mx2 = mp.x.saturating_add(ms.width as i32);
        let my2 = mp.y.saturating_add(ms.height as i32);

        let ix = wx2.min(mx2) - wx1.max(mx1);
        let iy = wy2.min(my2) - wy1.max(my1);
        ix >= 60 && iy >= 60
    })
}

fn capture_and_schedule_window_state(window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let dock_state = window.state::<DockState>();
    if !dock_state.startup_resolved.load(Ordering::SeqCst) {
        return;
    }
    if let Ok(d) = dock_state.is_docked.lock() {
        if *d {
            return;
        }
    }
    if let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) {
        if size.width >= 200 && size.height >= 200 && pos.x > -30000 && pos.y > -30000 {
            schedule_window_state_save(
                window.app_handle(),
                SavedWindowState {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    ..Default::default()
                },
            );
        }
    }
}

fn platform_get_autostart() -> Result<bool, String> {
    #[cfg(windows)]
    {
        return win_native::get_autostart_enabled();
    }
    #[cfg(target_os = "macos")]
    {
        return mac_native::get_autostart_enabled();
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Ok(false)
    }
}

fn platform_set_autostart(enabled: bool) -> Result<bool, String> {
    #[cfg(windows)]
    {
        return win_native::set_autostart_enabled(enabled);
    }
    #[cfg(target_os = "macos")]
    {
        return mac_native::set_autostart_enabled(enabled);
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = enabled;
        Err("この OS ではスタートアップ登録に対応していません".to_string())
    }
}

#[tauri::command]
fn get_platform() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(windows)]
    {
        "windows"
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        "linux"
    }
}

struct WatcherState {
    watcher: Mutex<Option<RecommendedWatcher>>,
}

struct DockState {
    saved_bounds: Mutex<Option<(f64, f64, f64, f64)>>, // (x, y, w, h)
    dock_edge: Mutex<String>,                         // "right" | "left"
    is_docked: Mutex<bool>,
    startup_resolved: AtomicBool,
    suppress_snap_until: Mutex<Instant>,
}

#[tauri::command]
async fn get_repo_status(repo_path: String) -> Result<git::RepoStatus, String> {
    git::get_repo_status(&repo_path).await
}

#[tauri::command]
async fn stage_file(repo_path: String, file_path: String) -> Result<(), String> {
    git::stage_file(&repo_path, &file_path).await
}

#[tauri::command]
async fn stage_files(repo_path: String, file_paths: Vec<String>) -> Result<(), String> {
    git::stage_files(&repo_path, &file_paths).await
}

#[tauri::command]
async fn unstage_file(
    repo_path: String,
    file_path: String,
    orig_path: Option<String>,
) -> Result<(), String> {
    git::unstage_file_with_orig(&repo_path, &file_path, orig_path.as_deref()).await
}

#[tauri::command]
async fn unstage_files(repo_path: String, file_paths: Vec<String>) -> Result<(), String> {
    git::unstage_files(&repo_path, &file_paths).await
}

#[tauri::command]
async fn stage_all(repo_path: String) -> Result<(), String> {
    git::stage_all(&repo_path).await
}

#[tauri::command]
async fn unstage_all(repo_path: String) -> Result<(), String> {
    git::unstage_all(&repo_path).await
}

#[tauri::command]
async fn discard_file(
    repo_path: String,
    file_path: String,
    is_untracked: bool,
) -> Result<(), String> {
    git::discard_file(&repo_path, &file_path, is_untracked).await
}

#[tauri::command]
async fn commit_changes(repo_path: String, message: String, amend: Option<bool>) -> Result<Option<ext_stash::Receipt>, String> {
    ext_stash::commit_with_receipt(&repo_path, &message, amend.unwrap_or(false)).await
}

#[tauri::command]
async fn fetch_repo(repo_path: String, progress: git::Progress) -> Result<String, String> {
    git::fetch_repo(&repo_path, progress).await
}

#[tauri::command]
async fn stash_push(repo_path: String) -> Result<String, String> {
    git::stash_push(&repo_path).await
}

#[tauri::command]
async fn get_commit_detail(repo_path: String, hash: String) -> Result<git::CommitDetail, String> {
    git::get_commit_detail(&repo_path, &hash).await
}

/// Diff ウィンドウからの操作要求 (ファイル移動・Stage など) をメインウィンドウへ中継する
#[tauri::command]
fn diff_request(app: AppHandle, payload: serde_json::Value) -> Result<(), String> {
    app.emit_to("main", "diff-request", payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn push_repo(repo_path: String) -> Result<String, String> {
    git::push_repo(&repo_path).await
}

#[tauri::command]
async fn pull_repo(repo_path: String, progress: git::Progress, mode: Option<String>) -> Result<String, String> {
    git::pull_repo(&repo_path, progress, mode.as_deref()).await
}

#[tauri::command]
fn cancel_transfer(job_id: u32) -> Result<(), String> {
    transfer_job::cancel(job_id).map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_branches(repo_path: String) -> Result<Vec<git::BranchItem>, String> {
    git::list_branches(&repo_path).await
}

#[tauri::command]
async fn checkout_branch(
    repo_path: String,
    branch_name: String,
    is_remote: bool,
) -> Result<String, String> {
    git::checkout_branch(&repo_path, &branch_name, is_remote).await
}

#[tauri::command]
async fn create_branch(repo_path: String, new_branch_name: String) -> Result<String, String> {
    git::create_branch(&repo_path, &new_branch_name).await
}

#[tauri::command]
async fn get_commit_log(repo_path: String, limit: Option<usize>) -> Result<Vec<git::CommitItem>, String> {
    git::get_commit_log(&repo_path, limit.unwrap_or(60)).await
}

#[tauri::command]
async fn get_commit_files(repo_path: String, hash: String) -> Result<Vec<git::CommitFile>, String> {
    git::get_commit_files(&repo_path, &hash).await
}

#[tauri::command]
async fn get_working_diff(
    repo_path: String,
    file_path: String,
    staged: bool,
    is_untracked: bool,
    ignore_whitespace: Option<bool>,
) -> Result<git::DiffResult, String> {
    git::get_working_diff(&repo_path, &file_path, staged, is_untracked, ignore_whitespace.unwrap_or(false)).await
}

#[tauri::command]
async fn get_commit_file_diff(
    repo_path: String,
    hash: String,
    file_path: String,
    ignore_whitespace: Option<bool>,
) -> Result<git::DiffResult, String> {
    git::get_commit_file_diff(&repo_path, &hash, &file_path, ignore_whitespace.unwrap_or(false)).await
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(transparent)]
struct DiffPayload(serde_json::Value);

fn position_diff_adjacent(app: &AppHandle, side: Option<String>) -> Result<String, String> {
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    let diff_win = app
        .get_webview_window("diff")
        .ok_or_else(|| "diff window not found".to_string())?;

    let scale = main_win.scale_factor().unwrap_or(1.0);
    let m_size = main_win.outer_size().map_err(|e| e.to_string())?;
    let m_pos = main_win.outer_position().map_err(|e| e.to_string())?;
    let d_size = diff_win.outer_size().map_err(|e| e.to_string())?;

    let main_w = m_size.width as f64 / scale;
    let main_h = m_size.height as f64 / scale;
    let main_x = m_pos.x as f64 / scale;
    let main_y = m_pos.y as f64 / scale;
    let diff_w = (d_size.width as f64 / scale).clamp(480.0, 960.0);

    let mut chosen = side.unwrap_or_else(|| "auto".to_string());
    let mut target_x = main_x - diff_w;

    if let Ok(Some(monitor)) = main_win.current_monitor() {
        let wa = monitor.work_area();
        let mon_x = wa.position.x as f64 / scale;
        let mon_w = wa.size.width as f64 / scale;
        let center_x = main_x + main_w / 2.0;

        if chosen == "auto" {
            chosen = if center_x > mon_x + mon_w / 2.0 {
                "left".to_string()
            } else {
                "right".to_string()
            };
        }

        if chosen == "left" {
            target_x = (main_x - diff_w).max(mon_x);
        } else {
            target_x = (main_x + main_w).min((mon_x + mon_w - diff_w).max(mon_x));
        }
    } else if chosen == "auto" {
        chosen = "left".to_string();
    }

    apply_bounds(&diff_win, target_x, main_y, diff_w, main_h, scale)?;
    Ok(chosen)
}

#[tauri::command]
fn show_diff_window(
    app: AppHandle,
    diff: Option<DiffPayload>,
    side: Option<String>,
) -> Result<String, String> {
    let diff_win = app
        .get_webview_window("diff")
        .ok_or_else(|| "diff window not found".to_string())?;

    if let Some(payload) = diff {
        let _ = app.emit_to("diff", "diff-data", payload);
    }

    let was_visible = diff_win.is_visible().unwrap_or(false);
    let chosen = if !was_visible || side.as_deref().is_some_and(|s| s == "left" || s == "right") {
        position_diff_adjacent(&app, side)?
    } else {
        "keep".to_string()
    };

    if chosen == "left" || chosen == "right" {
        let _ = app.emit_to("diff", "diff-side", chosen.clone());
    }

    if !was_visible {
        diff_win.show().map_err(|e| e.to_string())?;
    }
    Ok(chosen)
}

#[tauri::command]
fn hide_diff_window(app: AppHandle) -> Result<(), String> {
    if let Some(diff_win) = app.get_webview_window("diff") {
        diff_win.hide().map_err(|e| e.to_string())?;
    }
    let _ = app.emit_to("main", "diff-closed", ());
    Ok(())
}

#[tauri::command]
fn toggle_diff_window(app: AppHandle, side: Option<String>) -> Result<bool, String> {
    let diff_win = app
        .get_webview_window("diff")
        .ok_or_else(|| "diff window not found".to_string())?;
    if diff_win.is_visible().unwrap_or(false) {
        diff_win.hide().map_err(|e| e.to_string())?;
        let _ = app.emit_to("main", "diff-closed", ());
        Ok(false)
    } else {
        let chosen = position_diff_adjacent(&app, side)?;
        let _ = app.emit_to("diff", "diff-side", chosen);
        diff_win.show().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

/// ログ画面 (ブランチ履歴・比較・マージ) を開く。repo_path / compare はログ画面へ渡して、
/// 表示するリポジトリと比較するブランチを切り替えさせる
#[tauri::command]
fn show_log_window(app: AppHandle, repo_path: Option<String>, compare: Option<String>) -> Result<(), String> {
    let win = app
        .get_webview_window("log")
        .ok_or_else(|| "log window not found".to_string())?;
    let _ = app.emit_to(
        "log",
        "log-open",
        serde_json::json!({ "repoPath": repo_path, "compare": compare }),
    );
    let _ = win.unminimize();
    win.show().map_err(|e| e.to_string())?;
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
fn hide_log_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("log") {
        win.hide().map_err(|e| e.to_string())?;
    }
    // 隠れている間は読み込みを止めさせる (隠れた WebView でも document.hidden にならないことがあるため明示する)
    let _ = app.emit_to("log", "log-hidden", ());
    Ok(())
}

/// ドック中は枠線・影・角丸を消して、透過したふくらみだけを見せる
fn apply_dock_chrome(window: &WebviewWindow, docked: bool) {
    let _ = window.set_resizable(!docked);
    let _ = window.set_shadow(!docked);
    #[cfg(windows)]
    {
        if let Ok(hwnd) = window.hwnd() {
            win_native::set_dock_chrome(hwnd.0, docked);
        }
    }
}

/// エッジタブとして吸着する。y_override (物理座標) があればその高さに置く。
/// edge_pref が "left" / "right" ならその端に、それ以外はウィンドウの位置から自動で決める
fn dock_window_internal(
    window: &WebviewWindow,
    state: &DockState,
    y_override: Option<i32>,
    edge_pref: Option<&str>,
) -> Result<String, String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;

    let cur_w = size.width as f64 / scale;
    let cur_h = size.height as f64 / scale;
    let cur_x = pos.x as f64 / scale;
    let cur_y = pos.y as f64 / scale;

    let mut guard = state.saved_bounds.lock().map_err(|e| e.to_string())?;
    let mut edge_guard = state.dock_edge.lock().map_err(|e| e.to_string())?;
    if let Ok(mut d) = state.is_docked.lock() {
        *d = true;
    }

    *guard = Some((cur_x, cur_y, cur_w.max(368.0), cur_h));
    let mut target_x = cur_x + cur_w - DOCK_W;
    let mut target_y = match y_override {
        Some(py) => py as f64 / scale,
        None => cur_y + (cur_h - DOCK_H) / 2.0,
    };

    if let Ok(Some(monitor)) = window.current_monitor() {
        let wa = monitor.work_area();
        let mon_x = wa.position.x as f64 / scale;
        let mon_y = wa.position.y as f64 / scale;
        let mon_w = wa.size.width as f64 / scale;
        let mon_h = wa.size.height as f64 / scale;
        let center_x = cur_x + cur_w / 2.0;

        let go_left = match edge_pref {
            Some("left") => true,
            Some("right") => false,
            _ => center_x < mon_x + mon_w / 2.0,
        };
        if go_left {
            *edge_guard = "left".to_string();
            target_x = mon_x;
        } else {
            *edge_guard = "right".to_string();
            target_x = mon_x + mon_w - DOCK_W;
        }
        target_y = target_y.clamp(mon_y + 8.0, (mon_y + mon_h - DOCK_H - 8.0).max(mon_y));
    }

    apply_dock_chrome(window, true);
    apply_bounds(window, target_x, target_y, DOCK_W, DOCK_H, scale)?;

    let edge = edge_guard.clone();
    let normal = (pos.x, pos.y, size.width, size.height);
    let dock_y = (target_y * scale).round() as i32;
    let edge_for_save = edge.clone();
    commit_window_state(window.app_handle(), move |st| {
        if normal.2 >= 200 && normal.3 >= 200 {
            st.x = normal.0;
            st.y = normal.1;
            st.width = normal.2;
            st.height = normal.3;
        }
        st.docked = true;
        st.dock_edge = Some(edge_for_save);
        st.dock_y = Some(dock_y);
    });
    Ok(edge)
}

fn undock_window_internal(window: &WebviewWindow, state: &DockState) -> Result<String, String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let cur_x = pos.x as f64 / scale;
    let cur_y = pos.y as f64 / scale;
    let _ = size;

    let mut guard = state.saved_bounds.lock().map_err(|e| e.to_string())?;
    let edge_guard = state.dock_edge.lock().map_err(|e| e.to_string())?;
    if let Ok(mut d) = state.is_docked.lock() {
        *d = false;
    }

    let (rx, ry, rw, rh) = guard.take().unwrap_or((cur_x - 350.0, cur_y, 368.0, 760.0));
    let mut target_x = rx;
    let mut target_y = ry;
    if let Ok(Some(monitor)) = window.current_monitor() {
        let wa = monitor.work_area();
        let mon_x = wa.position.x as f64 / scale;
        let mon_y = wa.position.y as f64 / scale;
        let mon_w = wa.size.width as f64 / scale;
        let mon_h = wa.size.height as f64 / scale;
        if *edge_guard == "right" {
            target_x = mon_x + mon_w - rw;
        } else if *edge_guard == "left" {
            target_x = mon_x;
        } else {
            target_x = target_x.clamp(mon_x, (mon_x + mon_w - rw).max(mon_x));
        }
        target_y = target_y.clamp(mon_y, (mon_y + mon_h - rh).max(mon_y));
    }
    apply_bounds(window, target_x, target_y, rw, rh, scale)?;
    apply_dock_chrome(window, false);

    let normal = (
        (target_x * scale).round() as i32,
        (target_y * scale).round() as i32,
        (rw * scale).round() as u32,
        (rh * scale).round() as u32,
    );
    commit_window_state(window.app_handle(), move |st| {
        st.x = normal.0;
        st.y = normal.1;
        st.width = normal.2;
        st.height = normal.3;
        st.docked = false;
    });
    Ok(edge_guard.clone())
}

/// 画面端 (右端または左端) にエッジタブとして吸着収納 / 復帰する
#[tauri::command]
fn set_window_docked(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DockState>,
    docked: bool,
    edge: Option<String>,
) -> Result<String, String> {
    if docked {
        if let Some(diff_win) = app.get_webview_window("diff") {
            let _ = diff_win.hide();
        }
    }
    if let Ok(mut sup) = state.suppress_snap_until.lock() {
        *sup = Instant::now() + Duration::from_millis(450);
    }
    if docked {
        dock_window_internal(&window, &state, None, edge.as_deref())
    } else {
        undock_window_internal(&window, &state)
    }
}

#[derive(serde::Serialize)]
struct DockInfo {
    docked: bool,
    edge: String,
    resolved: bool,
}

/// 起動時に UI がドック状態を同期するための取得用コマンド
#[tauri::command]
fn get_dock_state(state: State<'_, DockState>) -> DockInfo {
    DockInfo {
        docked: state.is_docked.lock().map(|d| *d).unwrap_or(false),
        edge: state
            .dock_edge
            .lock()
            .map(|e| e.clone())
            .unwrap_or_else(|_| "right".to_string()),
        resolved: state.startup_resolved.load(Ordering::SeqCst),
    }
}

/// UI の準備ができたらウィンドウを表示する (ドック状態での起動時のちらつき防止)
#[tauri::command]
fn ui_ready(window: WebviewWindow, state: State<'_, DockState>) {
    ext_update::signal_healthy();
    if !state.startup_resolved.load(Ordering::SeqCst) {
        return;
    }
    if !window.is_visible().unwrap_or(true) {
        let _ = window.show();
    }
}

#[tauri::command]
async fn pick_repo_folder(app: AppHandle, window: WebviewWindow) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Git リポジトリを選択")
        .set_parent(&window)
        .pick_folder(move |folder| {
            let path = folder.and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().to_string());
            let _ = tx.send(path);
        });
    rx.await.map_err(|e| e.to_string())
}

#[cfg(windows)]
fn explorer_folder_command(path: &str) -> std::process::Command {
    // git worktree list は Windows でも / 区切り。Explorer には通常の Windows パスを渡す。
    let mut command = std::process::Command::new("explorer.exe");
    command.arg(path.replace('/', "\\"));
    command
}

#[tauri::command]
fn open_in_explorer(path: String) -> Result<(), String> {
    // explorer にファイルを渡すと実行されてしまうため、フォルダだけを受け付ける
    if !Path::new(&path).is_dir() {
        return Err("フォルダが見つかりません".to_string());
    }
    #[cfg(windows)]
    {
        explorer_folder_command(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        mac_native::open_folder(&path)?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn hide_window(app: AppHandle) -> Result<(), String> {
    if let Some(diff_win) = app.get_webview_window("diff") {
        let _ = diff_win.hide();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        main_win.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn close_window(app: AppHandle) {
    save_window_state_now(&app);
    ext_update::apply_on_exit(&app);
    app.exit(0);
}

#[tauri::command]
fn get_autostart() -> Result<bool, String> {
    platform_get_autostart()
}

#[tauri::command]
fn set_autostart(
    app: AppHandle,
    tray_state: State<'_, TrayState>,
    enabled: bool,
) -> Result<bool, String> {
    let actual = platform_set_autostart(enabled)?;
    if let Ok(guard) = tray_state.autostart_item.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_checked(actual);
        }
    }
    let _ = app.emit_to("main", "autostart-changed", actual);
    Ok(actual)
}

#[tauri::command]
fn set_always_on_top(app: AppHandle, pinned: bool) -> Result<(), String> {
    if let Some(main_win) = app.get_webview_window("main") {
        main_win.set_always_on_top(pinned).map_err(|e| e.to_string())?;
    }
    if let Some(diff_win) = app.get_webview_window("diff") {
        let _ = diff_win.set_always_on_top(pinned);
    }
    Ok(())
}

/// 監視イベントの通知間隔。間隔内に来たイベントは捨てずに、間隔の終わりにまとめて 1 回通知する
const WATCH_THROTTLE: Duration = Duration::from_millis(450);

struct WatchThrottle {
    last: Instant,
    pending: bool,
}

/// 常駐させる `git check-ignore --stdin` プロセス (パスごとに git を起動すると、セキュリティソフト入りの PC で非常に遅い)
struct CheckIgnoreProc {
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    stdout: std::io::BufReader<std::process::ChildStdout>,
}

impl CheckIgnoreProc {
    fn spawn(root: &Path) -> Option<Self> {
        use std::process::Stdio;
        let mut cmd = std::process::Command::new("git");
        cmd.args(["check-ignore", "--stdin", "-z", "-v", "-n"])
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd.spawn().ok()?;
        let stdin = child.stdin.take()?;
        let stdout = std::io::BufReader::new(child.stdout.take()?);
        Some(Self { child, stdin, stdout })
    }

    /// 1 パスを問い合わせる。応答は NUL 区切りの 4 フィールド (source, linenum, pattern, pathname)。
    /// source が空なら一致なし、pattern が ! で始まる場合は否定パターンなので無視されない。
    fn query(&mut self, arg: &str) -> Option<bool> {
        use std::io::{BufRead, Write};
        self.stdin.write_all(arg.as_bytes()).ok()?;
        self.stdin.write_all(&[0]).ok()?;
        self.stdin.flush().ok()?;
        let mut fields: Vec<Vec<u8>> = Vec::with_capacity(4);
        for _ in 0..4 {
            let mut buf = Vec::new();
            let n = self.stdout.read_until(0, &mut buf).ok()?;
            if n == 0 {
                return None;
            }
            buf.pop();
            fields.push(buf);
        }
        Some(!fields[0].is_empty() && !fields[2].starts_with(b"!"))
    }
}

impl Drop for CheckIgnoreProc {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// .gitignore で無視されるパスかを常駐の `git check-ignore` で調べる (ディレクトリ単位で結果をキャッシュ)
struct IgnoreChecker {
    root: PathBuf,
    cache: Mutex<HashMap<PathBuf, bool>>,
    proc: Mutex<Option<CheckIgnoreProc>>,
}

impl IgnoreChecker {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            cache: Mutex::new(HashMap::new()),
            proc: Mutex::new(None),
        }
    }

    fn check(&self, rel: &Path, is_dir: bool) -> bool {
        if let Ok(cache) = self.cache.lock() {
            if let Some(v) = cache.get(rel) {
                return *v;
            }
        }
        let mut arg = rel.to_string_lossy().replace('\\', "/");
        if is_dir {
            arg.push('/');
        }
        // 失敗 (プロセス異常終了など) は無視しない扱い。次回は起動し直す
        let result = match self.proc.lock() {
            Ok(mut guard) => {
                if guard.is_none() {
                    *guard = CheckIgnoreProc::spawn(&self.root);
                }
                match guard.as_mut().map(|p| p.query(&arg)) {
                    Some(Some(v)) => Some(v),
                    _ => {
                        *guard = None;
                        None
                    }
                }
            }
            Err(_) => None,
        };
        let ignored = result.unwrap_or(false);
        if result.is_some() {
            if let Ok(mut cache) = self.cache.lock() {
                if cache.len() > 20_000 {
                    cache.clear();
                }
                cache.insert(rel.to_path_buf(), ignored);
            }
        }
        ignored
    }

    fn is_ignored(&self, path: &Path) -> bool {
        let Ok(rel) = path.strip_prefix(&self.root) else {
            return false;
        };
        let comps: Vec<_> = rel.components().collect();
        if comps.is_empty() {
            return false;
        }
        if comps[0].as_os_str() == ".git" {
            return false;
        }
        // 上位のディレクトリから順に調べ、無視されるディレクトリの中なら以降は調べない
        let mut prefix = PathBuf::new();
        for (i, c) in comps.iter().enumerate() {
            prefix.push(c.as_os_str());
            let is_last = i + 1 == comps.len();
            let is_dir = !is_last || path.is_dir();
            if self.check(&prefix, is_dir) {
                return true;
            }
        }
        false
    }

    fn clear(&self) {
        if let Ok(mut cache) = self.cache.lock() {
            cache.clear();
        }
        // 常駐プロセスは ignore ファイルを読み込み済みなので、作り直して最新の内容を反映する
        if let Ok(mut proc) = self.proc.lock() {
            *proc = None;
        }
    }
}

fn emit_repo_changed_throttled(app: &AppHandle, throttle: &Arc<Mutex<WatchThrottle>>) {
    let Ok(mut t) = throttle.lock() else {
        return;
    };
    let elapsed = t.last.elapsed();
    if elapsed >= WATCH_THROTTLE {
        t.last = Instant::now();
        drop(t);
        let _ = app.emit("repo-changed", ());
    } else if !t.pending {
        t.pending = true;
        let wait = WATCH_THROTTLE - elapsed;
        let app = app.clone();
        let throttle = throttle.clone();
        std::thread::spawn(move || {
            std::thread::sleep(wait);
            if let Ok(mut t) = throttle.lock() {
                t.pending = false;
                t.last = Instant::now();
            }
            let _ = app.emit("repo-changed", ());
        });
    }
}

/// .git 配下の監視除外対象 (lock 一時ファイル / objects / fsmonitor--daemon) かどうかを判定する。
/// 作業ツリーの Cargo.lock や yarn.lock などは除外しない。
fn is_git_internal_noise(path: &Path) -> bool {
    let mut comps = path.components().map(|c| c.as_os_str());
    if !comps.any(|c| c == ".git") {
        return false;
    }
    let rest: Vec<_> = comps.collect();
    if rest.is_empty() {
        return false;
    }
    if rest.first().is_some_and(|c| *c == "objects" || *c == "fsmonitor--daemon") {
        return true;
    }
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".lock"))
}

#[tauri::command]
fn watch_repo(
    app: AppHandle,
    state: State<'_, WatcherState>,
    repo_path: String,
) -> Result<(), String> {
    let mut guard = state.watcher.lock().map_err(|e| e.to_string())?;
    *guard = None;
    let _ = app.emit_to("diff", "diff-data", ());
    if repo_path.is_empty() {
        return Ok(());
    }

    let throttle = Arc::new(Mutex::new(WatchThrottle {
        last: Instant::now() - Duration::from_secs(5),
        pending: false,
    }));
    let checker = IgnoreChecker::new(PathBuf::from(&repo_path));
    let app_handle = app.clone();

    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if let Ok(event) = res {
            // .gitignore が変わったら無視判定をやり直す
            if event.paths.iter().any(|p| {
                p.file_name().is_some_and(|n| n == ".gitignore") || p.ends_with(Path::new(".git").join("info").join("exclude"))
            }) {
                checker.clear();
            }
            // .git/index.lock などの一時ファイル・オブジェクト・ignore 対象 (target/ 等) の更新は無視する。
            // core.fsmonitor=true では git status のたびに .git/fsmonitor--daemon/ に cookie ファイルが作られるため、
            // これも無視しないと status → 監視イベント → status … と更新が止まらず、結果が表示されない
            let ignored = event.paths.iter().all(|p| {
                is_git_internal_noise(p) || checker.is_ignored(p)
            });
            if ignored {
                return;
            }
            emit_repo_changed_throttled(&app_handle, &throttle);
        }
    })
    .map_err(|e| e.to_string())?;

    watcher
        .watch(Path::new(&repo_path), RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;

    *guard = Some(watcher);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "macos")]
    mac_native::init_path();

    if ext_update::run_updater() {
        return;
    }
    #[cfg(windows)]
    let single_instance_guard = match win_native::acquire_single_instance() {
        Some(guard) => guard,
        None => return,
    };
    #[cfg(windows)]
    let show_event_raw = single_instance_guard.event_raw();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(WatcherState {
            watcher: Mutex::new(None),
        })
        .manage(DockState {
            saved_bounds: Mutex::new(None),
            dock_edge: Mutex::new("right".to_string()),
            is_docked: Mutex::new(false),
            startup_resolved: AtomicBool::new(false),
            suppress_snap_until: Mutex::new(Instant::now()),
        })
        .manage(WindowPersistState {
            latest: Mutex::new(None),
            save_seq: AtomicU64::new(0),
        })
        .manage(AppPersistState::default())
        .manage(ext_update::UpdateState::default())
        .manage(TrayState {
            autostart_item: Mutex::new(None),
        })
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            if let Ok(app_menu) = mac_native::build_app_menu(app.handle()) {
                let _ = app.set_menu(app_menu);
            }
            ext_update::start(app.handle());
            #[cfg(windows)]
            {
                let app_handle = app.handle().clone();
                win_native::spawn_show_listener(show_event_raw, move || {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.unminimize();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                });

                for label in ["main", "diff", "log"] {
                    if let Some(win) = app.get_webview_window(label) {
                        if let Ok(hwnd) = win.hwnd() {
                            win_native::disable_accent_border(hwnd.0);
                        }
                    }
                }
            }

            if let Some(main_win) = app.get_webview_window("main") {
                if let Ok(mut sup) = app.state::<DockState>().suppress_snap_until.lock() {
                    *sup = Instant::now() + Duration::from_millis(500);
                }
                let mut restore_docked: Option<(i32, Option<String>)> = None;
                let restored = if let Some(saved) = load_window_state(app.handle()) {
                    if is_visible_on_any_monitor(&main_win, &saved) {
                        let _ = apply_physical_bounds(&main_win, saved.x, saved.y, saved.width, saved.height);
                        if saved.docked {
                            restore_docked = Some((saved.dock_y.unwrap_or(saved.y), saved.dock_edge.clone()));
                        }
                        if let Ok(mut latest) = app.state::<WindowPersistState>().latest.lock() {
                            *latest = Some(saved);
                        }
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                if !restored {
                    let _ = main_win.center();
                }
                let docked_ok = match restore_docked {
                    Some((dock_y, dock_edge)) => dock_window_internal(
                        &main_win,
                        &app.state::<DockState>(),
                        Some(dock_y),
                        dock_edge.as_deref(),
                    )
                    .is_ok(),
                    None => false,
                };
                app.state::<DockState>()
                    .startup_resolved
                    .store(true, Ordering::SeqCst);
                if docked_ok {
                    // ウィンドウはこの setup より先に作られて読み込みを始めているため、UI が先に
                    // get_dock_state を呼ぶと「ドックしていない」と判定してしまう。ドック後に通知して追従させる
                    let edge = app
                        .state::<DockState>()
                        .dock_edge
                        .lock()
                        .map(|e| e.clone())
                        .unwrap_or_else(|_| "right".to_string());
                    let _ = app.emit_to("main", "dock-restored", edge);
                    // UI がドック表示に切り替わってから ui_ready で表示する。万一 JS が失敗しても出す
                    let fallback = main_win.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(1500)).await;
                        if !fallback.is_visible().unwrap_or(true) {
                            let _ = fallback.show();
                        }
                    });
                } else {
                    let _ = main_win.show();
                }
            }
            app.state::<DockState>()
                .startup_resolved
                .store(true, Ordering::SeqCst);

            let show_item = MenuItem::with_id(app, "toggle", "表示 / 非表示", true, None::<&str>)?;
            let autostart_checked = platform_get_autostart().unwrap_or(false);
            let autostart_label = if cfg!(target_os = "macos") {
                "ログイン時に自動起動"
            } else {
                "Windows 起動時に自動起動"
            };
            let autostart_item = CheckMenuItem::with_id(
                app,
                "autostart",
                autostart_label,
                true,
                autostart_checked,
                None::<&str>,
            )?;
            if let Ok(mut guard) = app.state::<TrayState>().autostart_item.lock() {
                *guard = Some(autostart_item.clone());
            }
            let sep_item = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &autostart_item, &sep_item, &quit_item])?;

            if let Some(icon) = app.default_window_icon().cloned() {
                let _tray = TrayIconBuilder::with_id("sidegit-tray")
                    .icon(icon)
                    .tooltip("SideGit - Lightweight Git Client")
                    .menu(&menu)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "toggle" => {
                            if let Some(win) = app.get_webview_window("main") {
                                if win.is_visible().unwrap_or(true) {
                                    let _ = win.hide();
                                } else {
                                    let _ = win.unminimize();
                                    let _ = win.show();
                                    let _ = win.set_focus();
                                }
                            }
                        }
                        "autostart" => {
                            let next = !platform_get_autostart().unwrap_or(false);
                            let actual = match platform_set_autostart(next) {
                                Ok(v) => v,
                                Err(_) => platform_get_autostart().unwrap_or(false),
                            };
                            if let Ok(guard) = app.state::<TrayState>().autostart_item.lock() {
                                if let Some(item) = guard.as_ref() {
                                    let _ = item.set_checked(actual);
                                }
                            }
                            let _ = app.emit_to("main", "autostart-changed", actual);
                        }
                        "quit" => {
                            save_window_state_now(app);
                            ext_update::apply_on_exit(app);
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        #[cfg(not(target_os = "macos"))]
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let app = tray.app_handle();
                            if let Some(win) = app.get_webview_window("main") {
                                if win.is_visible().unwrap_or(true) {
                                    let _ = win.hide();
                                } else {
                                    let _ = win.unminimize();
                                    let _ = win.show();
                                    let _ = win.set_focus();
                                }
                            }
                        }
                        #[cfg(target_os = "macos")]
                        let _ = (tray, event);
                    })
                    .build(app)?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // ログ画面は閉じても破棄せず隠す (次に開くとき読み込み直さずに済む)
            if window.label() == "log" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = window.app_handle().emit_to("log", "log-hidden", ());
                }
                return;
            }
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::Moved(_) => {
                    let state = window.state::<DockState>();
                    if let Ok(d) = state.is_docked.lock() {
                        if *d {
                            return;
                        }
                    }
                    let mut snapped = false;
                    let allow_snap = state
                        .suppress_snap_until
                        .lock()
                        .map(|sup| Instant::now() >= *sup)
                        .unwrap_or(true);
                    if allow_snap {
                        if let (Ok(pos), Ok(size), Ok(Some(monitor))) = (
                            window.outer_position(),
                            window.outer_size(),
                            window.current_monitor(),
                        ) {
                            let scale = window.scale_factor().unwrap_or(1.0);
                            let wa = monitor.work_area();
                            let mon_x = wa.position.x as f64 / scale;
                            let mon_w = wa.size.width as f64 / scale;
                            let cur_x = pos.x as f64 / scale;
                            let cur_y = pos.y as f64 / scale;
                            let cur_w = size.width as f64 / scale;
                            let cur_h = size.height as f64 / scale;
                            let snap_threshold = 22.0;

                            if (cur_x - mon_x).abs() <= snap_threshold && (cur_x - mon_x).abs() > 0.5 {
                                if let Ok(mut sup) = state.suppress_snap_until.lock() {
                                    *sup = Instant::now() + Duration::from_millis(220);
                                }
                                if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                                    let _ = apply_bounds(&w, mon_x, cur_y, cur_w, cur_h, scale);
                                }
                                let px = (mon_x * scale).round() as i32;
                                schedule_window_state_save(
                                    window.app_handle(),
                                    SavedWindowState {
                                        x: px,
                                        y: pos.y,
                                        width: size.width,
                                        height: size.height,
                                        ..Default::default()
                                    },
                                );
                                snapped = true;
                            } else if ((cur_x + cur_w) - (mon_x + mon_w)).abs() <= snap_threshold
                                && ((cur_x + cur_w) - (mon_x + mon_w)).abs() > 0.5
                            {
                                if let Ok(mut sup) = state.suppress_snap_until.lock() {
                                    *sup = Instant::now() + Duration::from_millis(220);
                                }
                                if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                                    let _ = apply_bounds(&w, mon_x + mon_w - cur_w, cur_y, cur_w, cur_h, scale);
                                }
                                let px = ((mon_x + mon_w - cur_w) * scale).round() as i32;
                                schedule_window_state_save(
                                    window.app_handle(),
                                    SavedWindowState {
                                        x: px,
                                        y: pos.y,
                                        width: size.width,
                                        height: size.height,
                                        ..Default::default()
                                    },
                                );
                                snapped = true;
                            }
                        }
                    }
                    if !snapped {
                        capture_and_schedule_window_state(window);
                    }
                }
                WindowEvent::Resized(_) => {
                    capture_and_schedule_window_state(window);
                }
                WindowEvent::CloseRequested { .. } => {
                    save_window_state_now(window.app_handle());
                    ext_update::apply_on_exit(window.app_handle());
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            ext_ai::apply_split,
            ext_ai::continue_split,
            ext_ai::preview_commit_message,
            ext_ai::generate_commit_message,
            ext_hunk::hunk_apply,
            get_repo_status,
            ext_search::search_commits,
            stage_file,
            stage_files,
            unstage_file,
            unstage_files,
            stage_all,
            unstage_all,
            discard_file,
            commit_changes,
            fetch_repo,
            cancel_transfer,
            stash_push,
            ext_stash::stash_list,
            ext_stash::stash_push_ext,
            ext_stash::stash_pop,
            ext_stash::stash_apply,
            ext_stash::stash_drop,
            ext_stash::undo_recent_commit,
            ext_stash::undo_commit_info,
            ext_stash::undo_last_commit,
            get_commit_detail,
            diff_request,
            push_repo,
            pull_repo,
            list_branches,
            checkout_branch,
            create_branch,
            ext_branches::ext_list_branches,
            ext_branches::ext_push_branch,
            ext_branches::ext_delete_branch,
            ext_branches::ext_delete_remote_branch,
            ext_branches::ext_rename_branch,
            ext_branches::ext_create_branch_from,
            ext_branches::ext_merge_branch,
            ext_branches::ext_merge_abort,
            get_commit_log,
            get_commit_files,
            get_working_diff,
            get_commit_file_diff,
            show_diff_window,
            ext_dashboard::get_repos_summary,
            ext_worktrees::worktree_list,
            ext_worktrees::worktree_commits,
            ext_worktrees::worktree_compare,
            ext_worktrees::worktree_diff,
            ext_worktrees::worktree_add,
            ext_worktrees::worktree_remove,
            ext_worktrees::worktree_code,
            ext_dashboard::set_tray_summary,
            ext_dashboard::notify_new_commits,
            hide_diff_window,
            toggle_diff_window,
            set_window_docked,
            get_dock_state,
            ui_ready,
            set_always_on_top,
            pick_repo_folder,
            open_in_explorer,
            hide_window,
            close_window,
            get_autostart,
            set_autostart,
            get_platform,
            watch_repo,
            ext_ctxmenu::ctx_reveal_in_explorer,
            ext_ctxmenu::ctx_open_default,
            ext_ctxmenu::ctx_add_to_gitignore,
            ext_ctxmenu::ctx_checkout_detached,
            ext_ctxmenu::ctx_create_branch_at,
            ext_ctxmenu::ctx_create_tag,
            ext_ctxmenu::ctx_delete_tag,
            ext_ctxmenu::ctx_push_tag,
            ext_ctxmenu::ctx_delete_remote_tag,
            ext_ctxmenu::ctx_cherry_pick,
            ext_ctxmenu::ctx_revert_commit,
            ext_ctxmenu::ctx_abort_op,
            ext_ctxmenu::ctx_continue_op,
            ext_ctxmenu::ctx_skip_op,
            ext_ctxmenu::ctx_resolve_conflict,
            ext_ctxmenu::ctx_restore_file_at,
            ext_ctxmenu::ctx_reset_to,
            ext_history::get_file_history,
            ext_history::get_file_commit_diff,
            ext_history::get_file_blame,
            show_log_window,
            hide_log_window,
            ext_logview::lv_list_refs,
            ext_logview::lv_get_log,
            ext_logview::lv_compare,
            ext_logview::lv_compare_file_diff,
            ext_logview::lv_revision_files,
            ext_logview::lv_revision_diff,
            ext_logview::lv_merge,
            ext_logview::lv_merge_abort,
            ext_logview::lv_rebase,
            ext_logview::lv_rebase_abort,
            ext_logview::lv_push_branch,
            ext_pr::pr_list,
            ext_pr::pr_detail,
            ext_pr::pr_for_commit,
            ext_repo_settings::repo_get_settings,
            ext_repo_settings::repo_save_settings,
            ext_repo_settings::repo_clear_credential,
            ext_update::update_status,
            ext_update::update_check,
            ext_update::update_configure,
            ext_update::update_open_notes,
            ext_update::update_apply,
            load_app_state,
            save_app_state,
        ])
        .build(tauri::generate_context!())
        .expect("error while building SideGit")
        .run(|app_handle, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app_handle, event);
        });

    #[cfg(windows)]
    drop(single_instance_guard);
}

#[cfg(test)]
mod app_state_tests {
    use super::*;

    #[test]
    fn merge_and_persist_app_state_preserves_other_fields() {
        let dir = std::env::temp_dir().join(format!(
            "sidegit_app_state_test_{}",
            std::process::id()
        ));
        let path = dir.join("app-state.json");
        let _ = std::fs::remove_dir_all(&dir);

        // 初期状態は空
        let empty = read_app_state_from_path(&path);
        assert_eq!(empty, PersistedAppState::default());

        // repos だけ保存
        merge_and_write_app_state(
            &path,
            Some(vec!["C:\\work\\a".into(), "C:\\work\\b".into()]),
            None,
            None,
        )
        .unwrap();

        // settings だけ更新しても repos は保持される
        merge_and_write_app_state(
            &path,
            None,
            Some(serde_json::json!({ "pinned": false, "lastRepo": "C:\\work\\a" })),
            None,
        )
        .unwrap();

        // account_presets だけ更新しても repos と settings は保持される
        merge_and_write_app_state(
            &path,
            None,
            None,
            Some(serde_json::json!([{ "id": "1", "name": "personal" }])),
        )
        .unwrap();

        let loaded = read_app_state_from_path(&path);
        assert_eq!(
            loaded.repos,
            Some(vec!["C:\\work\\a".to_string(), "C:\\work\\b".to_string()])
        );
        assert_eq!(
            loaded.settings,
            Some(serde_json::json!({ "pinned": false, "lastRepo": "C:\\work\\a" }))
        );
        assert_eq!(
            loaded.account_presets,
            Some(serde_json::json!([{ "id": "1", "name": "personal" }]))
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn watcher_ignores_only_git_internal_lock_and_noise() {
        assert!(is_git_internal_noise(Path::new("repo/.git/index.lock")));
        assert!(is_git_internal_noise(Path::new("repo/.git/refs/heads/main.lock")));
        assert!(is_git_internal_noise(Path::new("repo/.git/objects/ab/cdef")));
        assert!(is_git_internal_noise(Path::new("repo/.git/fsmonitor--daemon/cookies/1")));
        assert!(!is_git_internal_noise(Path::new("repo/Cargo.lock")));
        assert!(!is_git_internal_noise(Path::new("repo/ui/yarn.lock")));
        assert!(!is_git_internal_noise(Path::new("repo/.git/HEAD")));
        assert!(!is_git_internal_noise(Path::new("repo/.git/index")));
    }
}
