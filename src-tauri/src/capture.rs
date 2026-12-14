use base64::Engine;
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ExtendedColorType, GenericImageView, ImageEncoder, RgbaImage};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::Emitter;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use xcap::Monitor;

const OVERLAY_LABEL_PREFIX: &str = "capture-overlay-";
/// The overlays cover every screen and take all clicks. If nothing closes them
/// (Esc not delivered, overlay page failed to load), close them after this long
/// so the user is never locked out of their computer.
const OVERLAY_TIMEOUT: Duration = Duration::from_secs(60);
/// Lets the overlay page render before the window is shown, to avoid a flash.
const OVERLAY_SHOW_DELAY: Duration = Duration::from_millis(100);
/// Longest side of an image sent to the model. Vision models downscale larger
/// images anyway, and a full 4K PNG is many MB to encode and pass around.
const MAX_IMAGE_SIDE: u32 = 2048;
/// Registered globally while the overlays are open, so Esc works even when
/// Windows does not give the overlay keyboard focus.
const ESCAPE_SHORTCUT: &str = "Escape";

#[derive(Debug, Serialize, Deserialize)]
pub struct SelectionCoords {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone)]
pub struct MonitorInfo {
    pub image: RgbaImage,
}

// Store captured images from all monitors temporarily for cropping
pub struct CaptureState {
    pub captured_monitors: Arc<Mutex<HashMap<usize, MonitorInfo>>>,
    pub overlay_active: Arc<AtomicBool>,
    /// Incremented for every capture, so a timeout only closes its own overlays.
    session: AtomicU64,
    /// Serializes opening overlays, so two quick presses cannot interleave.
    start_lock: tokio::sync::Mutex<()>,
    escape_registered: AtomicBool,
}

impl Default for CaptureState {
    fn default() -> Self {
        Self {
            captured_monitors: Arc::default(),
            overlay_active: Arc::new(AtomicBool::new(false)),
            session: AtomicU64::new(0),
            start_lock: tokio::sync::Mutex::new(()),
            escape_registered: AtomicBool::new(false),
        }
    }
}

/// A monitor's screenshot plus where its overlay window goes, in logical units.
struct CapturedMonitor {
    image: RgbaImage,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    is_primary: bool,
}

fn lock_monitors(state: &CaptureState) -> MutexGuard<'_, HashMap<usize, MonitorInfo>> {
    state
        .captured_monitors
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn overlay_label(idx: usize) -> String {
    format!("{}{}", OVERLAY_LABEL_PREFIX, idx)
}

fn destroy_overlay_windows(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label.starts_with(OVERLAY_LABEL_PREFIX) {
            window.destroy().ok();
        }
    }
}

fn arm_escape(app: &AppHandle) {
    let state = app.state::<CaptureState>();
    if state.escape_registered.swap(true, Ordering::SeqCst) {
        return;
    }
    let result = app
        .global_shortcut()
        .on_shortcut(ESCAPE_SHORTCUT, |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                let app = app.clone();
                // The plugin holds its shortcut lock while running this handler,
                // and closing unregisters this shortcut, so close on another task.
                tauri::async_runtime::spawn(async move {
                    close_overlays(&app, true);
                });
            }
        });
    if let Err(e) = result {
        // Another app may own Esc. The overlay page still handles Esc when
        // focused, and the timeout still applies.
        state.escape_registered.store(false, Ordering::SeqCst);
        eprintln!("Could not register Esc for screen capture: {}", e);
    }
}

fn disarm_escape(app: &AppHandle) {
    let state = app.state::<CaptureState>();
    if state.escape_registered.swap(false, Ordering::SeqCst) {
        if let Err(e) = app.global_shortcut().unregister(ESCAPE_SHORTCUT) {
            eprintln!("Could not unregister Esc for screen capture: {}", e);
        }
    }
}

/// Closes every overlay and frees the screenshots. Safe to call repeatedly.
/// `notify` tells the app windows the capture ended without a selection.
fn close_overlays(app: &AppHandle, notify: bool) {
    let state = app.state::<CaptureState>();
    disarm_escape(app);
    destroy_overlay_windows(app);
    lock_monitors(&state).clear();
    state.overlay_active.store(false, Ordering::SeqCst);

    if notify {
        if let Err(e) = app.emit("capture-closed", ()) {
            eprintln!("Failed to emit capture-closed: {}", e);
        }
    }
}

fn spawn_overlay_timeout(app: AppHandle, session: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(OVERLAY_TIMEOUT).await;
        let state = app.state::<CaptureState>();
        // Holding the start lock means a new capture cannot be opening right now.
        let _start_guard = state.start_lock.lock().await;
        if state.session.load(Ordering::SeqCst) == session
            && state.overlay_active.load(Ordering::SeqCst)
        {
            eprintln!("Screen capture overlay timed out; closing it");
            close_overlays(&app, true);
        }
    });
}

/// Captures every monitor. Blocking work (GDI/DXGI on Windows), so it runs on
/// a blocking thread instead of an async worker.
fn capture_all_monitors(
    layouts: Vec<tauri::Monitor>,
) -> Result<Vec<CapturedMonitor>, String> {
    let monitors = Monitor::all().map_err(|e| format!("Failed to get monitors: {}", e))?;
    if monitors.is_empty() {
        return Err("No monitors found".to_string());
    }
    if layouts.len() != monitors.len() {
        eprintln!(
            "Monitor count mismatch between capture ({}) and layout ({}); falling back to capture dimensions",
            monitors.len(),
            layouts.len()
        );
    }

    monitors
        .iter()
        .enumerate()
        .map(|(idx, monitor)| {
            let image = monitor
                .capture_image()
                .map_err(|e| format!("Failed to capture monitor {}: {}", idx, e))?;

            // Sizes are physical pixels; windows are placed in logical units.
            let (x, y, width, height) = if let Some(display) = layouts.get(idx) {
                let scale = display.scale_factor();
                (
                    display.position().x as f64 / scale,
                    display.position().y as f64 / scale,
                    display.size().width as f64 / scale,
                    display.size().height as f64 / scale,
                )
            } else {
                let scale = (monitor.scale_factor() as f64).max(1.0);
                (
                    monitor.x() as f64 / scale,
                    monitor.y() as f64 / scale,
                    monitor.width() as f64 / scale,
                    monitor.height() as f64 / scale,
                )
            };

            Ok(CapturedMonitor {
                image,
                x,
                y,
                width,
                height,
                is_primary: monitor.is_primary(),
            })
        })
        .collect()
}

async fn open_overlays(app: &AppHandle) -> Result<(), String> {
    let layouts = app
        .available_monitors()
        .map_err(|e| format!("Failed to get monitor layout: {}", e))?;

    let captured = tauri::async_runtime::spawn_blocking(move || capture_all_monitors(layouts))
        .await
        .map_err(|e| format!("Screen capture task failed: {}", e))??;

    let state = app.state::<CaptureState>();
    let mut placements = Vec::with_capacity(captured.len());
    {
        let mut stored = lock_monitors(&state);
        stored.clear();
        for (idx, monitor) in captured.into_iter().enumerate() {
            placements.push((
                idx,
                monitor.x,
                monitor.y,
                monitor.width,
                monitor.height,
                monitor.is_primary,
            ));
            stored.insert(
                idx,
                MonitorInfo {
                    image: monitor.image,
                },
            );
        }
    }

    // Build every overlay hidden, wait once for them to render, then show them.
    let mut windows = Vec::with_capacity(placements.len());
    for (idx, x, y, width, height, is_primary) in placements {
        let overlay = WebviewWindowBuilder::new(
            app,
            overlay_label(idx),
            WebviewUrl::App("index.html".into()),
        )
        .title("Screen Capture")
        .inner_size(width, height)
        .position(x, y)
        .transparent(true)
        .always_on_top(true)
        .decorations(false)
        .skip_taskbar(true)
        .resizable(false)
        .closable(false)
        .minimizable(false)
        .maximizable(false)
        .visible(false)
        .focused(true)
        .accept_first_mouse(true)
        .build()
        .map_err(|e| format!("Failed to create overlay window {}: {}", idx, e))?;
        windows.push((overlay, is_primary));
    }

    tokio::time::sleep(OVERLAY_SHOW_DELAY).await;

    for (overlay, _) in &windows {
        overlay.show().ok();
        overlay.set_always_on_top(true).ok();
    }
    if let Some((primary, _)) = windows.iter().find(|(_, is_primary)| *is_primary) {
        primary.set_focus().ok();
    }

    Ok(())
}

#[tauri::command]
pub async fn start_screen_capture(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<CaptureState>();
    let _start_guard = state.start_lock.lock().await;

    // A previous capture may still be open (double press, or left behind by an
    // error). Replace it. No "capture-closed" here: the caller has already
    // marked this new capture as its own, and that event would reset it.
    close_overlays(&app, false);

    let session = state.session.fetch_add(1, Ordering::SeqCst) + 1;
    state.overlay_active.store(true, Ordering::SeqCst);

    if let Err(e) = open_overlays(&app).await {
        close_overlays(&app, false);
        return Err(e);
    }

    // The overlays can be closed (cancel or a finished selection) while they
    // were still opening. Destroy any built after that; whoever closed them
    // already told the app windows.
    if !state.overlay_active.load(Ordering::SeqCst) {
        close_overlays(&app, false);
        return Ok(());
    }

    arm_escape(&app);
    spawn_overlay_timeout(app.clone(), session);
    Ok(())
}

// close overlay window
#[tauri::command]
pub fn close_overlay_window(app: tauri::AppHandle) -> Result<(), String> {
    close_overlays(&app, true);
    Ok(())
}

/// Encodes a screenshot as base64 PNG, downscaled to `MAX_IMAGE_SIDE` and
/// without the alpha channel (screens are opaque).
fn encode_png_base64(image: RgbaImage) -> Result<String, String> {
    let mut image = DynamicImage::ImageRgba8(image);
    if image.width().max(image.height()) > MAX_IMAGE_SIDE {
        image = image.resize(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE, FilterType::Triangle);
    }
    let rgb = image.into_rgb8();

    let mut png_buffer = Vec::new();
    PngEncoder::new(&mut png_buffer)
        .write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            ExtendedColorType::Rgb8,
        )
        .map_err(|e| format!("Failed to encode to PNG: {}", e))?;

    Ok(base64::engine::general_purpose::STANDARD.encode(png_buffer))
}

fn crop_and_encode(image: RgbaImage, coords: SelectionCoords) -> Result<String, String> {
    let img_width = image.width();
    let img_height = image.height();

    // Ensure coordinates are within bounds
    let x = coords.x.min(img_width.saturating_sub(1));
    let y = coords.y.min(img_height.saturating_sub(1));
    let width = coords.width.min(img_width.saturating_sub(x));
    let height = coords.height.min(img_height.saturating_sub(y));
    if width == 0 || height == 0 {
        return Err("Invalid selection dimensions".to_string());
    }

    let cropped = image.view(x, y, width, height).to_image();
    encode_png_base64(cropped)
}

#[tauri::command]
pub async fn capture_selected_area(
    app: tauri::AppHandle,
    coords: SelectionCoords,
    monitor_index: usize,
) -> Result<(), String> {
    let state = app.state::<CaptureState>();
    // Take the screenshot out and release the lock before the slow encode.
    let monitor_info = lock_monitors(&state).remove(&monitor_index);

    // The selection is finished either way: give the screen back right away.
    close_overlays(&app, false);

    let result = match monitor_info {
        None => Err(format!(
            "No captured image found for monitor {}",
            monitor_index
        )),
        Some(info) if coords.width == 0 || coords.height == 0 => {
            drop(info);
            Err("Invalid selection dimensions".to_string())
        }
        Some(info) => {
            tauri::async_runtime::spawn_blocking(move || crop_and_encode(info.image, coords))
                .await
                .map_err(|e| format!("Encoding task failed: {}", e))
                .and_then(|encoded| encoded)
        }
    };

    match result {
        Ok(base64_str) => app
            .emit("captured-selection", &base64_str)
            .map_err(|e| format!("Failed to emit captured-selection event: {}", e)),
        Err(e) => {
            // Let the app windows stop waiting for a selection.
            let _ = app.emit("capture-closed", ());
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn capture_to_base64(window: tauri::WebviewWindow) -> Result<String, String> {
    let monitor_fallback = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());

    let geometry = match (window.outer_position(), window.outer_size()) {
        (Ok(position), Ok(size)) => {
            let width = size.width.min(i32::MAX as u32) as i32;
            let height = size.height.min(i32::MAX as u32) as i32;
            let left = position.x;
            let top = position.y;
            (
                left,
                top,
                left.saturating_add(width),
                top.saturating_add(height),
                left.saturating_add(width / 2),
                top.saturating_add(height / 2),
            )
        }
        _ => {
            if let Some(monitor) = &monitor_fallback {
                let position = monitor.position();
                let size = monitor.size();
                let width = size.width.min(i32::MAX as u32) as i32;
                let height = size.height.min(i32::MAX as u32) as i32;
                let left = position.x;
                let top = position.y;
                (
                    left,
                    top,
                    left.saturating_add(width),
                    top.saturating_add(height),
                    left.saturating_add(width / 2),
                    top.saturating_add(height / 2),
                )
            } else {
                (0, 0, 0, 0, 0, 0)
            }
        }
    };

    let (window_left, window_top, window_right, window_bottom, window_center_x, window_center_y) =
        geometry;

    tauri::async_runtime::spawn_blocking(move || {
        let monitors = Monitor::all().map_err(|e| format!("Failed to get monitors: {}", e))?;
        if monitors.is_empty() {
            return Err("No monitors found".to_string());
        }

        let mut best_idx: Option<usize> = None;
        let mut best_area: i64 = 0;

        for (idx, monitor) in monitors.iter().enumerate() {
            let monitor_left = monitor.x();
            let monitor_top = monitor.y();
            let monitor_right = monitor_left.saturating_add(monitor.width() as i32);
            let monitor_bottom = monitor_top.saturating_add(monitor.height() as i32);

            let overlap_width =
                (window_right.min(monitor_right) - window_left.max(monitor_left)).max(0);
            let overlap_height =
                (window_bottom.min(monitor_bottom) - window_top.max(monitor_top)).max(0);
            let area = (overlap_width as i64) * (overlap_height as i64);

            if area > best_area {
                best_area = area;
                best_idx = Some(idx);
            }
        }

        let target_idx = if let Some(idx) = best_idx {
            idx
        } else {
            let mut closest_idx = 0usize;
            let mut closest_distance = i128::MAX;

            for (idx, monitor) in monitors.iter().enumerate() {
                let monitor_center_x = monitor.x().saturating_add(monitor.width() as i32 / 2);
                let monitor_center_y = monitor.y().saturating_add(monitor.height() as i32 / 2);
                let dx = (window_center_x - monitor_center_x) as i128;
                let dy = (window_center_y - monitor_center_y) as i128;
                let distance = dx * dx + dy * dy;

                if distance < closest_distance {
                    closest_distance = distance;
                    closest_idx = idx;
                }
            }

            closest_idx
        };

        let monitor = monitors
            .into_iter()
            .enumerate()
            .find_map(|(idx, monitor)| {
                if idx == target_idx {
                    Some(monitor)
                } else {
                    None
                }
            })
            .ok_or_else(|| "Failed to determine target monitor".to_string())?;

        let image = monitor
            .capture_image()
            .map_err(|e| format!("Failed to capture image: {}", e))?;
        encode_png_base64(image)
    })
    .await
    .map_err(|e| format!("Task panicked: {}", e))?
}
