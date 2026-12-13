mod git;

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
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
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;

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
    }

    pub fn disable_accent_border(hwnd: *mut c_void) {
        let border = BORDER_DARK_COLORREF;
        let caption = CAPTION_DARK_COLORREF;
        unsafe {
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

fn apply_bounds(window: &WebviewWindow, x: f64, y: f64, w: f64, h: f64, scale: f64) -> Result<(), String> {
    let px = (x * scale).round() as i32;
    let py = (y * scale).round() as i32;
    let pw = (w * scale).round() as i32;
    let ph = (h * scale).round() as i32;

    #[cfg(windows)]
    {
        if let Ok(hwnd) = window.hwnd() {
            win_native::set_bounds_atomic(hwnd.0, px, py, pw, ph);
            return Ok(());
        }
    }

    window
        .set_size(tauri::PhysicalSize::new(pw.max(1) as u32, ph.max(1) as u32))
        .map_err(|e| e.to_string())?;
    window
        .set_position(tauri::PhysicalPosition::new(px, py))
        .map_err(|e| e.to_string())?;
    Ok(())
}

struct WatcherState {
    watcher: Mutex<Option<RecommendedWatcher>>,
}

struct DockState {
    saved_bounds: Mutex<Option<(f64, f64, f64, f64)>>, // (x, y, w, h)
    dock_edge: Mutex<String>,                         // "right" | "left"
    is_docked: Mutex<bool>,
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
async fn unstage_file(repo_path: String, file_path: String) -> Result<(), String> {
    git::unstage_file(&repo_path, &file_path).await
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
async fn commit_changes(repo_path: String, message: String, amend: Option<bool>) -> Result<String, String> {
    git::commit_changes(&repo_path, &message, amend.unwrap_or(false)).await
}

#[tauri::command]
async fn fetch_repo(repo_path: String) -> Result<String, String> {
    git::fetch_repo(&repo_path).await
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
async fn pull_repo(repo_path: String) -> Result<String, String> {
    git::pull_repo(&repo_path).await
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
) -> Result<git::DiffResult, String> {
    git::get_working_diff(&repo_path, &file_path, staged, is_untracked).await
}

#[tauri::command]
async fn get_commit_file_diff(
    repo_path: String,
    hash: String,
    file_path: String,
) -> Result<git::DiffResult, String> {
    git::get_commit_file_diff(&repo_path, &hash, &file_path).await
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
        let mon_x = monitor.position().x as f64 / scale;
        let mon_w = monitor.size().width as f64 / scale;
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

/// 画面端 (右端または左端) にエッジタブ (幅 44px) として吸着収納 / 復帰する
#[tauri::command]
fn set_window_docked(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, DockState>,
    docked: bool,
) -> Result<String, String> {
    if docked {
        if let Some(diff_win) = app.get_webview_window("diff") {
            let _ = diff_win.hide();
        }
    }
    if let Ok(mut sup) = state.suppress_snap_until.lock() {
        *sup = Instant::now() + Duration::from_millis(450);
    }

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
        *d = docked;
    }

    if docked {
        *guard = Some((cur_x, cur_y, cur_w.max(368.0), cur_h));
        let dock_w = 54.0;
        let dock_h = 104.0;
        let mut target_x = cur_x + cur_w - dock_w;
        let mut target_y = cur_y + (cur_h - dock_h) / 2.0;

        if let Ok(Some(monitor)) = window.current_monitor() {
            let m_pos = monitor.position();
            let m_size = monitor.size();
            let mon_x = m_pos.x as f64 / scale;
            let mon_y = m_pos.y as f64 / scale;
            let mon_w = m_size.width as f64 / scale;
            let mon_h = m_size.height as f64 / scale;
            let center_x = cur_x + cur_w / 2.0;

            if center_x < mon_x + mon_w / 2.0 {
                *edge_guard = "left".to_string();
                target_x = mon_x;
            } else {
                *edge_guard = "right".to_string();
                target_x = mon_x + mon_w - dock_w;
            }
            target_y = target_y.clamp(mon_y + 24.0, (mon_y + mon_h - dock_h - 48.0).max(mon_y));
        }

        apply_bounds(&window, target_x, target_y, dock_w, dock_h, scale)?;
        Ok(edge_guard.clone())
    } else {
        let (rx, ry, rw, rh) = guard.take().unwrap_or((cur_x - 350.0, cur_y, 368.0, 760.0));
        let mut target_x = rx;
        let mut target_y = ry;
        if let Ok(Some(monitor)) = window.current_monitor() {
            let m_pos = monitor.position();
            let m_size = monitor.size();
            let mon_x = m_pos.x as f64 / scale;
            let mon_y = m_pos.y as f64 / scale;
            let mon_w = m_size.width as f64 / scale;
            let mon_h = m_size.height as f64 / scale;
            if *edge_guard == "right" {
                target_x = mon_x + mon_w - rw;
            } else if *edge_guard == "left" {
                target_x = mon_x;
            } else {
                target_x = target_x.clamp(mon_x, (mon_x + mon_w - rw).max(mon_x));
            }
            target_y = target_y.clamp(mon_y, (mon_y + mon_h - rh).max(mon_y));
        }
        apply_bounds(&window, target_x, target_y, rw, rh, scale)?;
        Ok(edge_guard.clone())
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

#[tauri::command]
fn open_in_explorer(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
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
    app.exit(0);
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

#[tauri::command]
fn watch_repo(
    app: AppHandle,
    state: State<'_, WatcherState>,
    repo_path: String,
) -> Result<(), String> {
    let mut guard = state.watcher.lock().map_err(|e| e.to_string())?;
    *guard = None;

    let last_emit = Mutex::new(Instant::now() - Duration::from_secs(5));
    let app_handle = app.clone();

    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if let Ok(event) = res {
            // .git/index.lock などの一時ファイル更新は無視する
            let ignored = event.paths.iter().all(|p| {
                let s = p.to_string_lossy();
                s.ends_with(".lock") || s.contains("\\.git\\objects\\")
            });
            if ignored {
                return;
            }
            if let Ok(mut last) = last_emit.lock() {
                if last.elapsed() >= Duration::from_millis(450) {
                    *last = Instant::now();
                    let _ = app_handle.emit("repo-changed", ());
                }
            }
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
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(WatcherState {
            watcher: Mutex::new(None),
        })
        .manage(DockState {
            saved_bounds: Mutex::new(None),
            dock_edge: Mutex::new("right".to_string()),
            is_docked: Mutex::new(false),
            suppress_snap_until: Mutex::new(Instant::now()),
        })
        .setup(|app| {
            #[cfg(windows)]
            for label in ["main", "diff"] {
                if let Some(win) = app.get_webview_window(label) {
                    if let Ok(hwnd) = win.hwnd() {
                        win_native::disable_accent_border(hwnd.0);
                    }
                }
            }
            let show_item = MenuItem::with_id(app, "toggle", "表示 / 非表示", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            if let Some(icon) = app.default_window_icon().cloned() {
                let _tray = TrayIconBuilder::new()
                    .icon(icon)
                    .tooltip("SideGit - Lightweight Git Client")
                    .menu(&menu)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "toggle" => {
                            if let Some(win) = app.get_webview_window("main") {
                                if win.is_visible().unwrap_or(true) {
                                    let _ = win.hide();
                                } else {
                                    let _ = win.show();
                                    let _ = win.set_focus();
                                }
                            }
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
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
                                    let _ = win.show();
                                    let _ = win.set_focus();
                                }
                            }
                        }
                    })
                    .build(app)?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let WindowEvent::Moved(_) = event {
                let state = window.state::<DockState>();
                if let Ok(d) = state.is_docked.lock() {
                    if *d {
                        return;
                    }
                }
                if let Ok(sup) = state.suppress_snap_until.lock() {
                    if Instant::now() < *sup {
                        return;
                    }
                }
                if let (Ok(pos), Ok(size), Ok(Some(monitor))) = (
                    window.outer_position(),
                    window.outer_size(),
                    window.current_monitor(),
                ) {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let mon_x = monitor.position().x as f64 / scale;
                    let mon_w = monitor.size().width as f64 / scale;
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
                    } else if ((cur_x + cur_w) - (mon_x + mon_w)).abs() <= snap_threshold
                        && ((cur_x + cur_w) - (mon_x + mon_w)).abs() > 0.5
                    {
                        if let Ok(mut sup) = state.suppress_snap_until.lock() {
                            *sup = Instant::now() + Duration::from_millis(220);
                        }
                        if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                            let _ = apply_bounds(&w, mon_x + mon_w - cur_w, cur_y, cur_w, cur_h, scale);
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_repo_status,
            stage_file,
            unstage_file,
            stage_all,
            unstage_all,
            discard_file,
            commit_changes,
            fetch_repo,
            stash_push,
            get_commit_detail,
            diff_request,
            push_repo,
            pull_repo,
            list_branches,
            checkout_branch,
            create_branch,
            get_commit_log,
            get_commit_files,
            get_working_diff,
            get_commit_file_diff,
            show_diff_window,
            hide_diff_window,
            toggle_diff_window,
            set_window_docked,
            set_always_on_top,
            pick_repo_folder,
            open_in_explorer,
            hide_window,
            close_window,
            watch_repo,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SideGit");
}
