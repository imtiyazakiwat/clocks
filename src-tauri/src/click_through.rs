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
#[cfg(not(target_os = "macos"))]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};

/// About 30 checks a second while the cursor is near the UI. The check is a
/// cursor read and a few rectangle comparisons; the window flag is only
/// changed when the answer changes.
const POLL_INTERVAL: Duration = Duration::from_millis(33);
/// Checks while the cursor is far from the UI, or click-through is off.
const IDLE_POLL_INTERVAL: Duration = Duration::from_millis(150);
/// "Near" (logical px): a fast mouse covers well under this in 150 ms
/// before reaching the UI, so the switch to clickable is never late.
const NEAR_DISTANCE: f64 = 400.0;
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

    /// Within `distance` of the rectangle (inside counts as near).
    fn near(&self, x: f64, y: f64, distance: f64) -> bool {
        let dx = (self.x - x).max(x - (self.x + self.width)).max(0.0);
        let dy = (self.y - y).max(y - (self.y + self.height)).max(0.0);
        dx * dx + dy * dy <= distance * distance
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
    /// Last window origin and scale, with the `moves` count it was read at.
    #[cfg(not(target_os = "macos"))]
    geometry: Mutex<Option<(u64, Geometry)>>,
    /// Bumped on every move, resize and scale change of the main window. The
    /// event handler runs on the UI thread, so it must not take a lock that a
    /// check may hold while waiting for the UI thread.
    #[cfg(not(target_os = "macos"))]
    moves: AtomicU64,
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
            Ok(()) => {
                state.ignoring.store(ignore, Ordering::SeqCst);
                // The cursor just left the UI. With the "invisible" cursor
                // setting the webview had it hidden, and once the window
                // ignores the mouse it never gets the chance to show it again.
                if ignore {
                    restore_system_cursor(app);
                }
            }
            Err(e) => eprintln!("Failed to set click-through: {}", e),
        }
    }
}

/// Shows the normal arrow cursor again. On macOS a cursor hidden by the
/// webview (CSS `cursor: none`) stays hidden over other apps when the mouse
/// leaves a non-activating panel, or when the panel is hidden under it.
#[cfg(target_os = "macos")]
pub fn restore_system_cursor<R: Runtime>(app: &AppHandle<R>) {
    let _ = app.run_on_main_thread(|| {
        // SAFETY: runs on the main thread, as AppKit requires.
        unsafe { objc2_app_kit::NSCursor::arrowCursor().set() };
    });
}

#[cfg(not(target_os = "macos"))]
pub fn restore_system_cursor<R: Runtime>(_app: &AppHandle<R>) {}

fn read_geometry<R: Runtime>(window: &tauri::WebviewWindow<R>) -> Option<Geometry> {
    let origin = window.inner_position().ok()?;
    let scale = window.scale_factor().ok()?;
    (scale > 0.0).then_some(Geometry {
        x: origin.x as f64,
        y: origin.y as f64,
        scale,
    })
}

/// The main window's origin and scale, read on every check. On macOS the
/// NSPanel delegate (lib.rs init) replaces tao's, so Moved/Resized events
/// never arrive and a cached origin goes stale after a drag, a move shortcut,
/// or the shift in window.rs keep_right_edge_on_screen. A stale origin made
/// clicks on the bar or the shared screen panel fall through to the app
/// underneath.
#[cfg(target_os = "macos")]
fn window_geometry<R: Runtime>(
    _state: &ClickThroughState,
    window: &tauri::WebviewWindow<R>,
) -> Option<Geometry> {
    read_geometry(window)
}

/// The main window's origin and scale. Each read is two blocking calls to the
/// UI thread, 30 times a second while the cursor is near the window, so keep
/// the last one until the window reports a move, resize or scale change
/// (Windows and Linux do; see `start`).
#[cfg(not(target_os = "macos"))]
fn window_geometry<R: Runtime>(
    state: &ClickThroughState,
    window: &tauri::WebviewWindow<R>,
) -> Option<Geometry> {
    let moves = state.moves.load(Ordering::SeqCst);
    let cached = *state.geometry.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((read_at, geometry)) = cached {
        if read_at == moves {
            return Some(geometry);
        }
    }
    // Read without holding the lock. A move during the read bumps `moves`,
    // so this value is read again at the next check.
    let fresh = read_geometry(window)?;
    *state.geometry.lock().unwrap_or_else(|p| p.into_inner()) = Some((moves, fresh));
    Some(fresh)
}

struct CursorCheck {
    /// The cursor is over the visible UI, so the window must take clicks.
    over_ui: bool,
    /// The cursor is close enough that it may reach the UI before the next
    /// slow check, so keep checking at the fast rate.
    near_window: bool,
}

const KEEP_CLICKABLE: CursorCheck = CursorCheck {
    over_ui: true,
    near_window: true,
};

/// Where the cursor is relative to the visible UI. Errs on the side of
/// "clickable": any failure to read the cursor or window keeps it clickable.
fn cursor_check<R: Runtime>(app: &AppHandle<R>) -> CursorCheck {
    let state = app.state::<ClickThroughState>();
    if state
        .regions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_none()
    {
        return KEEP_CLICKABLE;
    }
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return KEEP_CLICKABLE;
    };
    let Some(geometry) = window_geometry(&state, &window) else {
        return KEEP_CLICKABLE;
    };
    let Ok(cursor) = window.cursor_position() else {
        return KEEP_CLICKABLE;
    };

    // Screen physical pixels -> window CSS pixels.
    let x = (cursor.x - geometry.x) / geometry.scale;
    let y = (cursor.y - geometry.y) / geometry.scale;
    let regions = state.regions.lock().unwrap_or_else(|p| p.into_inner());
    let Some(regions) = regions.as_ref() else {
        return KEEP_CLICKABLE;
    };
    CursorCheck {
        over_ui: regions.iter().any(|r| r.contains(x, y)),
        near_window: regions.iter().any(|r| r.near(x, y, NEAR_DISTANCE)),
    }
}

/// Starts the cursor watcher once. Runs for the life of the app.
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<ClickThroughState>();
    if state.started.swap(true, Ordering::SeqCst) {
        return;
    }

    // Windows and Linux report moves, resizes and scale changes; each one
    // makes the next check read the window geometry again.
    #[cfg(not(target_os = "macos"))]
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let handle = app.clone();
        window.on_window_event(move |event| {
            if matches!(
                event,
                tauri::WindowEvent::Moved(_)
                    | tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::ScaleFactorChanged { .. }
            ) {
                handle
                    .state::<ClickThroughState>()
                    .moves
                    .fetch_add(1, Ordering::SeqCst);
            }
        });
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut delay = POLL_INTERVAL;
        loop {
            tokio::time::sleep(delay).await;
            let state = app.state::<ClickThroughState>();
            if state.disabled.load(Ordering::SeqCst) {
                delay = IDLE_POLL_INTERVAL;
                continue;
            }
            // Window calls are dispatched to the UI thread; keep the whole
            // check off this async worker so it never blocks other tasks.
            let check_app = app.clone();
            let check = tauri::async_runtime::spawn_blocking(move || cursor_check(&check_app))
                .await
                .unwrap_or(CursorCheck {
                    over_ui: true,
                    near_window: true,
                });
            set_ignore(&app, !check.over_ui);
            // Check often only while the cursor is near the window.
            delay = if check.near_window {
                POLL_INTERVAL
            } else {
                IDLE_POLL_INTERVAL
            };
        }
    });
}

#[cfg(test)]
mod tests {
    use super::HitRect;

    #[test]
    fn near_measures_distance_to_the_rectangle_edge() {
        let rect = HitRect {
            x: 100.0,
            y: 100.0,
            width: 200.0,
            height: 50.0,
        };
        assert!(rect.near(150.0, 120.0, 10.0)); // inside
        assert!(rect.near(350.0, 120.0, 60.0)); // 50 px right of the edge
        assert!(!rect.near(350.0, 120.0, 40.0));
        assert!(rect.near(330.0, 190.0, 50.0)); // corner: 30/40/50 triangle
        assert!(!rect.near(330.0, 190.0, 49.0));
    }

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
