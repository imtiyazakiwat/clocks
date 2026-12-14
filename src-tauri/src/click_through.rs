//! Lets clicks on the empty, transparent parts of the main window reach the
//! apps underneath, while the visible Clocks UI stays clickable.
//!
//! Windows (and macOS) deliver clicks to a window even where its pixels are
//! fully transparent, so the area around the bar and popovers blocked the
//! apps below it. The frontend reports the screen rectangles of its visible
//! parts; this module watches the cursor and turns "ignore cursor events" on
//! only while the cursor is outside all of them.
//!
//! The check has to live here: while the window ignores the cursor, the
//! webview receives no mouse events at all, so it cannot tell when the cursor
//! comes back over the UI.
use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};

/// About 30 checks a second. The check is a cursor read and a few rectangle
/// comparisons; the window flag is only changed when the answer changes.
const POLL_INTERVAL: Duration = Duration::from_millis(33);
/// Extra margin (logical px) around each region, so edges and borders stay clickable.
const HIT_MARGIN: f64 = 4.0;
const MAIN_WINDOW: &str = "main";

/// A rectangle in CSS pixels, relative to the main window's top-left corner.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl HitRect {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x - HIT_MARGIN
            && x <= self.x + self.width + HIT_MARGIN
            && y >= self.y - HIT_MARGIN
            && y <= self.y + self.height + HIT_MARGIN
    }
}

#[derive(Default)]
pub struct ClickThroughState {
    /// None until the frontend reports its regions; until then the whole
    /// window stays clickable, as before this feature.
    regions: Mutex<Option<Vec<HitRect>>>,
    /// Turned off by the user (shortcut or setting) to make the whole window
    /// clickable again.
    disabled: AtomicBool,
    /// What the window currently has, so the flag is only set on changes.
    ignoring: AtomicBool,
    started: AtomicBool,
    /// Window origin (physical px) and scale, kept current from window
    /// events, so each check needs only one call to the UI thread.
    geometry: Mutex<Option<Geometry>>,
}

#[derive(Clone, Copy)]
struct Geometry {
    x: f64,
    y: f64,
    scale: f64,
}

/// Called by the frontend whenever the visible UI changes size or position.
#[tauri::command]
pub fn update_hit_regions(app: AppHandle, regions: Vec<HitRect>) {
    let state = app.state::<ClickThroughState>();
    let valid: Vec<HitRect> = regions
        .into_iter()
        .filter(|r| r.width > 0.0 && r.height > 0.0 && r.x.is_finite() && r.y.is_finite())
        .collect();
    *state.regions.lock().unwrap_or_else(|p| p.into_inner()) = Some(valid);
}

/// Turns click-through on or off. Off makes the whole window clickable.
#[tauri::command]
pub fn set_click_through_enabled(app: AppHandle, enabled: bool) {
    let state = app.state::<ClickThroughState>();
    state.disabled.store(!enabled, Ordering::SeqCst);
    if !enabled {
        set_ignore(&app, false);
    }
}

fn set_ignore<R: Runtime>(app: &AppHandle<R>, ignore: bool) {
    let state = app.state::<ClickThroughState>();
    if state.ignoring.load(Ordering::SeqCst) == ignore {
        return;
    }
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        match window.set_ignore_cursor_events(ignore) {
            Ok(()) => state.ignoring.store(ignore, Ordering::SeqCst),
            Err(e) => eprintln!("Failed to set click-through: {}", e),
        }
    }
}

fn read_geometry<R: Runtime>(window: &tauri::WebviewWindow<R>) -> Option<Geometry> {
    let origin = window.inner_position().ok()?;
    let scale = window.scale_factor().ok()?;
    (scale > 0.0).then_some(Geometry {
        x: origin.x as f64,
        y: origin.y as f64,
        scale,
    })
}

/// Whether the cursor is over the visible UI. Errs on the side of "yes":
/// any failure to read the cursor or window keeps the window clickable.
fn cursor_over_ui<R: Runtime>(app: &AppHandle<R>) -> bool {
    let state = app.state::<ClickThroughState>();
    if state
        .regions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_none()
    {
        return true;
    }
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return true;
    };
    let cached = *state.geometry.lock().unwrap_or_else(|p| p.into_inner());
    let Some(geometry) = cached.or_else(|| {
        let fresh = read_geometry(&window);
        *state.geometry.lock().unwrap_or_else(|p| p.into_inner()) = fresh;
        fresh
    }) else {
        return true;
    };
    let Ok(cursor) = window.cursor_position() else {
        return true;
    };

    // Screen physical pixels -> window CSS pixels.
    let x = (cursor.x - geometry.x) / geometry.scale;
    let y = (cursor.y - geometry.y) / geometry.scale;
    let regions = state.regions.lock().unwrap_or_else(|p| p.into_inner());
    regions
        .as_ref()
        .map_or(true, |regions| regions.iter().any(|r| r.contains(x, y)))
}

/// Starts the cursor watcher once. Runs for the life of the app.
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<ClickThroughState>();
    if state.started.swap(true, Ordering::SeqCst) {
        return;
    }

    // Drop the cached geometry whenever the window moves, resizes or changes
    // monitor scale; the next check reads it again.
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let handle = app.clone();
        window.on_window_event(move |event| {
            if matches!(
                event,
                tauri::WindowEvent::Moved(_)
                    | tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::ScaleFactorChanged { .. }
            ) {
                let state = handle.state::<ClickThroughState>();
                *state.geometry.lock().unwrap_or_else(|p| p.into_inner()) = None;
            }
        });
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(POLL_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let state = app.state::<ClickThroughState>();
            if state.disabled.load(Ordering::SeqCst) {
                continue;
            }
            // Window calls are dispatched to the UI thread; keep the whole
            // check off this async worker so it never blocks other tasks.
            let check_app = app.clone();
            let over_ui = tauri::async_runtime::spawn_blocking(move || cursor_over_ui(&check_app))
                .await
                .unwrap_or(true);
            set_ignore(&app, !over_ui);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::HitRect;

    #[test]
    fn contains_includes_margin_and_excludes_far_points() {
        let rect = HitRect {
            x: 10.0,
            y: 10.0,
            width: 100.0,
            height: 40.0,
        };
        assert!(rect.contains(10.0, 10.0));
        assert!(rect.contains(60.0, 30.0));
        assert!(rect.contains(7.0, 52.0)); // inside the margin
        assert!(!rect.contains(200.0, 30.0));
        assert!(!rect.contains(60.0, 100.0));
    }
}
