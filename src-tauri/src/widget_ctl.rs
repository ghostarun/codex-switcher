//! Authoritative controller for the floating quota widget (`quota-overlay`).
//!
//! Architecture (X11/XWayland + GTK3 / Tauri 2 — WebKitGTK software-rendering safe):
//! - Single `Mutex<WidgetState>` owns mode (`Floating | Docked(Edge) | Peek(Edge)`),
//!   visibility, drag settling, and saved geometry.
//! - All GTK/X11 window & monitor operations execute strictly on the GTK main thread
//!   (`run_on_main_thread`) to prevent XCB multi-thread queue corruption.
//! - Because some Linux PCs run WebKitGTK with `WEBKIT_DISABLE_COMPOSITING_MODE=1`,
//!   hiding uses real `window.hide()`/`show()` and edge-tucking uses a compact `16×68`
//!   edge-rail window (no CSS `zoom`, no `translateX` slide ghosts, no stale alpha frames).
//! - Focus tracking uses `stdbuf -oL xprop -root -spy _NET_ACTIVE_WINDOW` with crisp
//!   hysteresis (30ms show / 120ms hide) and never hides during hover, drag, or peek.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewWindow, WebviewWindowBuilder,
};

pub const SHADOW_PAD: f64 = 4.0;
const RAIL_W: f64 = 16.0;
const RAIL_H: f64 = 68.0;
const SNAP_PX: i32 = 16;
const SLAM_TUCK_PX: i32 = 2;
const ANCHOR_EDGE_PX: i32 = 48;
const SHOW_HYSTERESIS: Duration = Duration::from_millis(30);
const HIDE_HYSTERESIS: Duration = Duration::from_millis(120);
const PEEK_OPEN_DELAY: Duration = Duration::from_millis(50);
const PEEK_CLOSE_DELAY: Duration = Duration::from_millis(140);
const DRAG_SETTLE_DELAY: Duration = Duration::from_millis(180);
const PROGRAMMATIC_MOVE_GUARD: Duration = Duration::from_millis(260);
const PEEK_CURSOR_POLL: Duration = Duration::from_millis(50);
const PEEK_GRACE_PX: f64 = 10.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Edge {
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Floating,
    Docked(Edge),
    Peek(Edge),
}

impl Mode {
    fn as_parts(self) -> (&'static str, Option<Edge>) {
        match self {
            Mode::Floating => ("floating", None),
            Mode::Docked(e) => ("docked", Some(e)),
            Mode::Peek(e) => ("peek", Some(e)),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct WidgetModeEvent {
    pub mode: &'static str,
    pub edge: Option<Edge>,
    pub visible: bool,
    pub shadow_pad: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct SavedGeometry {
    x: i32,
    y: i32,
    #[serde(default)]
    monitor_name: Option<String>,
    #[serde(default)]
    edge: Option<Edge>,
}

#[derive(Debug, Clone, Copy)]
enum FocusSignal {
    Focused,
    Unfocused,
    Unknown,
}

enum CtlMsg {
    SettingsChanged,
    FocusChanged(FocusSignal),
    Wake,
    RescheduleTimer,
}

struct WidgetState {
    mode: Mode,
    floating_pos: Option<(i32, i32)>,
    dock_center_y: Option<i32>,
    monitor_name: Option<String>,
    card_w: f64,
    card_h: f64,
    enabled: bool,
    shown: bool,
    focus_visible: bool,
    last_top: Option<bool>,
    pointer_inside: bool,
    hovering_rail: bool,
    dragging: bool,
    programmatic_until: Instant,
    last_user_move: Option<Instant>,
    peek_open_at: Option<Instant>,
    peek_close_at: Option<Instant>,
    pos_confirm_at: Option<Instant>,
    pos_confirm_target: Option<(i32, i32)>,
    focus_raw: FocusSignal,
    focus_pending_at: Option<Instant>,
    focus_pending_target: Option<bool>,
}

impl WidgetState {
    fn new(saved: Option<SavedGeometry>) -> Self {
        let now = Instant::now();
        let (mode, floating_pos, monitor_name) = match saved {
            Some(g) => (
                g.edge.map(Mode::Docked).unwrap_or(Mode::Floating),
                Some((g.x, g.y)),
                g.monitor_name,
            ),
            None => (Mode::Floating, None, None),
        };
        Self {
            mode,
            floating_pos,
            dock_center_y: None,
            monitor_name,
            card_w: 156.0,
            card_h: 220.0,
            enabled: true,
            shown: false,
            focus_visible: true,
            last_top: None,
            pointer_inside: false,
            hovering_rail: false,
            dragging: false,
            programmatic_until: now,
            last_user_move: None,
            peek_open_at: None,
            peek_close_at: None,
            pos_confirm_at: None,
            pos_confirm_target: None,
            focus_raw: FocusSignal::Unknown,
            focus_pending_at: None,
            focus_pending_target: None,
        }
    }

    fn card_logical_size(&self) -> (f64, f64) {
        (
            (self.card_w + SHADOW_PAD * 2.0).ceil(),
            (self.card_h + SHADOW_PAD * 2.0).ceil(),
        )
    }

    fn target_logical_size(&self) -> (f64, f64) {
        match self.mode {
            Mode::Docked(_) => (RAIL_W, RAIL_H),
            Mode::Floating | Mode::Peek(_) => self.card_logical_size(),
        }
    }

    fn event_payload(&self) -> WidgetModeEvent {
        let (mode, edge) = self.mode.as_parts();
        WidgetModeEvent {
            mode,
            edge,
            visible: self.enabled && self.focus_visible,
            shadow_pad: SHADOW_PAD,
        }
    }
}

static STATE: OnceLock<Mutex<WidgetState>> = OnceLock::new();
static TX: OnceLock<Mutex<Sender<CtlMsg>>> = OnceLock::new();
static RECONCILE_PENDING: AtomicBool = AtomicBool::new(false);

fn state_mutex() -> &'static Mutex<WidgetState> {
    STATE.get_or_init(|| Mutex::new(WidgetState::new(load_saved_geometry())))
}

fn send_msg(msg: CtlMsg) {
    if let Some(tx) = TX.get() {
        if let Ok(guard) = tx.lock() {
            let _ = guard.send(msg);
        }
    }
}

pub fn notify_settings_changed() {
    send_msg(CtlMsg::SettingsChanged);
}

fn position_file() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".codex-switcher/widget-position.json"))
}

fn parse_saved_geometry(raw: &[u8]) -> Option<SavedGeometry> {
    if let Ok(g) = serde_json::from_slice::<SavedGeometry>(raw) {
        return Some(g);
    }
    serde_json::from_slice::<(i32, i32)>(raw)
        .ok()
        .map(|(x, y)| SavedGeometry {
            x,
            y,
            monitor_name: None,
            edge: None,
        })
}

fn load_saved_geometry() -> Option<SavedGeometry> {
    let file = position_file()?;
    let raw = std::fs::read(file).ok()?;
    parse_saved_geometry(&raw)
}

fn save_geometry(g: &SavedGeometry) {
    let Some(file) = position_file() else { return };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(bytes) = serde_json::to_vec(g) {
        let tmp = file.with_extension("json.tmp");
        if std::fs::write(&tmp, &bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &file);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WorkArea {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    scale_milli: i32,
}

impl WorkArea {
    fn scale(self) -> f64 {
        (self.scale_milli as f64 / 1000.0).max(0.5)
    }
    fn clamp_pos(self, x: i32, y: i32, win_w: i32, win_h: i32) -> (i32, i32) {
        let max_x = (self.x + self.w - win_w).max(self.x);
        let max_y = (self.y + self.h - win_h).max(self.y);
        (x.clamp(self.x, max_x), y.clamp(self.y, max_y))
    }
    fn edge_x(self, edge: Edge, win_w: i32) -> i32 {
        match edge {
            Edge::Left => self.x,
            Edge::Right => (self.x + self.w - win_w).max(self.x),
        }
    }
}

fn monitor_work_area(
    window: &WebviewWindow,
    preferred_name: Option<&str>,
) -> Option<(WorkArea, Option<String>)> {
    let preferred = preferred_name.and_then(|name| {
        window
            .available_monitors()
            .ok()?
            .into_iter()
            .find(|m| m.name().map(|n| n.as_str()) == Some(name))
    });
    let monitor = preferred
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten())?;
    let wa = monitor.work_area();
    let area = WorkArea {
        x: wa.position.x,
        y: wa.position.y,
        w: wa.size.width as i32,
        h: wa.size.height as i32,
        scale_milli: (monitor.scale_factor() * 1000.0).round() as i32,
    };
    Some((area, monitor.name().cloned()))
}

fn active_monitor_work_area(window: &WebviewWindow) -> Option<(WorkArea, Option<String>)> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())?;
    let wa = monitor.work_area();
    let area = WorkArea {
        x: wa.position.x,
        y: wa.position.y,
        w: wa.size.width as i32,
        h: wa.size.height as i32,
        scale_milli: (monitor.scale_factor() * 1000.0).round() as i32,
    };
    Some((area, monitor.name().cloned()))
}

/// Anchors a floating window during size changes: if the card sits near the right or bottom
/// edge of the work area, grow inward (leftward / upward) instead of overflowing off-screen.
fn anchor_on_resize(
    pos: (i32, i32),
    old_size: (i32, i32),
    new_size: (i32, i32),
    area: WorkArea,
    mode: Mode,
) -> (i32, i32) {
    let (mut x, mut y) = pos;
    let (old_w, old_h) = old_size;
    let (new_w, new_h) = new_size;
    match mode {
        Mode::Docked(edge) | Mode::Peek(edge) => {
            x = area.edge_x(edge, new_w);
            let near_bottom = (area.y + area.h) - (pos.1 + old_h) <= ANCHOR_EDGE_PX;
            if near_bottom {
                y = pos.1 + old_h - new_h;
            }
        }
        Mode::Floating => {
            let near_right = (area.x + area.w) - (pos.0 + old_w) <= ANCHOR_EDGE_PX;
            let near_bottom = (area.y + area.h) - (pos.1 + old_h) <= ANCHOR_EDGE_PX;
            if near_right {
                x = pos.0 + old_w - new_w;
            }
            if near_bottom {
                y = pos.1 + old_h - new_h;
            }
        }
    }
    area.clamp_pos(x, y, new_w, new_h)
}

fn emit_mode(window: &WebviewWindow, payload: WidgetModeEvent) {
    let _ = window.emit("widget-mode", payload);
}

fn apply_geometry_here(
    window: &WebviewWindow,
    pos: Option<(i32, i32)>,
    size: Option<(f64, f64)>,
    show_first: bool,
) {
    let cur_x = window.outer_position().ok().map(|p| p.x);
    let moving_left = match (cur_x, pos) {
        (Some(cx), Some((nx, _))) => nx < cx,
        _ => false,
    };
    // When expanding leftward from the right edge, move left BEFORE growing so Mutter
    // never clamps the growing window. When shrinking rightward, shrink BEFORE moving right.
    if moving_left {
        if let Some((x, y)) = pos {
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
        if let Some((w, h)) = size {
            let _ = window.set_size(LogicalSize::new(w, h));
        }
    } else {
        if let Some((w, h)) = size {
            let _ = window.set_size(LogicalSize::new(w, h));
        }
        if let Some((x, y)) = pos {
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }
    if show_first {
        let _ = window.show();
        if let Some((x, y)) = pos {
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }
    // Schedule one short confirmation move after Mutter processes the X11 resize configure,
    // guaranteeing flush edge placement even when shrinking from card -> slim rail.
    if size.is_some() {
        if let Some(target) = pos {
            if let Ok(mut st) = state_mutex().lock() {
                st.pos_confirm_at = Some(Instant::now() + Duration::from_millis(45));
                st.pos_confirm_target = Some(target);
            }
            send_msg(CtlMsg::RescheduleTimer);
        }
    }
}

fn schedule_reconcile(app: &AppHandle) {
    if RECONCILE_PENDING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app_main = app.clone();
    if app
        .run_on_main_thread(move || {
            RECONCILE_PENDING.store(false, Ordering::SeqCst);
            reconcile(&app_main);
        })
        .is_err()
    {
        RECONCILE_PENDING.store(false, Ordering::SeqCst);
    }
}

pub fn ensure_window(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window("quota-overlay").is_none() {
        let initial_size = {
            let st = state_mutex().lock().map_err(|e| e.to_string())?;
            st.target_logical_size()
        };
        let (win_w, win_h) = initial_size;
        let mut builder = WebviewWindowBuilder::new(
            app,
            "quota-overlay",
            tauri::WebviewUrl::App("index.html".into()),
        )
        .title("Codex Quota")
        .inner_size(win_w, win_h)
        .resizable(true)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focusable(false)
        .focused(false)
        .visible(false);

        if let Ok(Some(monitor)) = app.primary_monitor() {
            let wa = monitor.work_area();
            let scale = monitor.scale_factor();
            let default_x = (wa.position.x as f64 + wa.size.width as f64) / scale - win_w - 12.0;
            let default_y = wa.position.y as f64 / scale + 28.0;
            builder = builder.position(default_x.max(wa.position.x as f64 / scale), default_y);
        }

        let window = builder.build().map_err(|e| e.to_string())?;
        let win_for_event = window.clone();
        window.on_window_event(move |event| {
            if let tauri::WindowEvent::Moved(pos) = event {
                let now = Instant::now();
                let mut wake = false;
                if let Ok(mut st) = state_mutex().lock() {
                    if now >= st.programmatic_until && st.shown {
                        if matches!(st.mode, Mode::Floating | Mode::Peek(_)) {
                            st.dragging = true;
                            st.last_user_move = Some(now);
                            if matches!(st.mode, Mode::Peek(_)) {
                                st.mode = Mode::Floating;
                                st.peek_open_at = None;
                                st.peek_close_at = None;
                                let payload = st.event_payload();
                                drop(st);
                                emit_mode(&win_for_event, payload);
                                wake = true;
                            } else {
                                st.floating_pos = Some((pos.x, pos.y));
                                wake = true;
                            }
                        }
                    }
                }
                if wake {
                    send_msg(CtlMsg::Wake);
                }
            }
        });
    }
    start_controller(app);
    Ok(())
}

fn start_controller(app: &AppHandle) {
    if TX.get().is_some() {
        send_msg(CtlMsg::SettingsChanged);
        return;
    }
    let (tx, rx) = mpsc::channel::<CtlMsg>();
    if TX.set(Mutex::new(tx.clone())).is_err() {
        return;
    }

    #[cfg(target_os = "linux")]
    {
        let app_focus = app.clone();
        let tx_focus = tx.clone();
        thread::spawn(move || run_linux_focus_watcher(app_focus, tx_focus));
    }

    let app_ctl = app.clone();
    thread::spawn(move || {
        let _ = tx.send(CtlMsg::SettingsChanged);
        loop {
            let timeout = next_deadline_timeout();
            match rx.recv_timeout(timeout) {
                Ok(CtlMsg::SettingsChanged) => {
                    recompute_focus_now(&app_ctl);
                    schedule_reconcile(&app_ctl);
                }
                Ok(CtlMsg::FocusChanged(sig)) => {
                    if let Ok(mut st) = state_mutex().lock() {
                        st.focus_raw = sig;
                    }
                    schedule_reconcile(&app_ctl);
                }
                Ok(CtlMsg::Wake) | Err(RecvTimeoutError::Timeout) => {
                    schedule_reconcile(&app_ctl);
                }
                Ok(CtlMsg::RescheduleTimer) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    });
}

fn next_deadline_timeout() -> Duration {
    let Ok(st) = state_mutex().lock() else {
        return Duration::from_millis(250);
    };
    let now = Instant::now();
    let mut soonest = Duration::from_secs(5);
    let mut consider = |t: Option<Instant>| {
        if let Some(deadline) = t {
            let rem = deadline.saturating_duration_since(now);
            if rem < soonest {
                soonest = rem;
            }
        }
    };
    consider(st.focus_pending_at);
    consider(st.peek_open_at);
    consider(st.peek_close_at);
    consider(st.pos_confirm_at);
    if let Some(last) = st.last_user_move {
        consider(Some(last + DRAG_SETTLE_DELAY));
    }
    if matches!(st.mode, Mode::Peek(_)) && st.shown {
        soonest = soonest.min(PEEK_CURSOR_POLL);
    }
    soonest.max(Duration::from_millis(16))
}

fn compute_mode_geometry(
    window: &WebviewWindow,
    st: &WidgetState,
) -> (Option<(i32, i32)>, (f64, f64)) {
    let size = st.target_logical_size();
    let Some((area, _)) = monitor_work_area(window, st.monitor_name.as_deref()) else {
        return (None, size);
    };
    let scale = area.scale();
    let pw = (size.0 * scale).round() as i32;
    let ph = (size.1 * scale).round() as i32;
    let default_center = area.y + area.h / 2;
    let center_y = st
        .dock_center_y
        .or_else(|| {
            st.floating_pos
                .map(|(_, y)| y + ((st.card_h * scale).round() as i32) / 2)
        })
        .unwrap_or(default_center);

    let pos = match st.mode {
        Mode::Docked(edge) => {
            let y = center_y - ph / 2;
            let (_, clamped_y) = area.clamp_pos(area.x, y, pw, ph);
            (area.edge_x(edge, pw), clamped_y)
        }
        Mode::Peek(edge) => {
            let y = center_y - ph / 2;
            let (_, clamped_y) = area.clamp_pos(area.x, y, pw, ph);
            (area.edge_x(edge, pw), clamped_y)
        }
        Mode::Floating => {
            if let Some((x, y)) = st.floating_pos {
                area.clamp_pos(x, y, pw, ph)
            } else {
                let x = area.x + area.w - pw - (12.0 * scale).round() as i32;
                let y = area.y + (24.0 * scale).round() as i32;
                area.clamp_pos(x, y, pw, ph)
            }
        }
    };
    (Some(pos), size)
}

/// Runs strictly on the GTK main thread.
fn reconcile(app: &AppHandle) {
    let Some(window) = app.get_webview_window("quota-overlay") else {
        return;
    };
    let settings = app
        .state::<crate::AppState>()
        .store
        .lock()
        .map(|s| s.settings.widget.clone())
        .unwrap_or_default();

    let now = Instant::now();
    let mut mode_event_to_emit: Option<WidgetModeEvent> = None;
    let mut hide_now = false;
    let mut geom_update: Option<(Option<(i32, i32)>, (f64, f64), bool)> = None;
    let mut confirm_pos: Option<(i32, i32)> = None;
    let mut settle_drag = false;
    let mut set_top: Option<bool> = None;
    let mut need_timer_wake = false;

    let peek_pointer_out = {
        let peek_edge = state_mutex()
            .lock()
            .ok()
            .and_then(|st| match st.mode {
                Mode::Peek(edge) if st.shown && !st.dragging => Some(edge),
                _ => None,
            });
        match peek_edge {
            Some(edge) => is_cursor_outside_peek(&window, edge),
            None => false,
        }
    };

    {
        let Ok(mut st) = state_mutex().lock() else { return };
        st.enabled = settings.enabled;
        if st.last_top != Some(settings.always_on_top) {
            st.last_top = Some(settings.always_on_top);
            set_top = Some(settings.always_on_top);
        }

        // 1. Focus auto-hide with snappy hysteresis (30ms show / 120ms hide).
        let want_focus = if settings.visibility == "always" {
            true
        } else {
            match st.focus_raw {
                FocusSignal::Focused | FocusSignal::Unknown => true,
                FocusSignal::Unfocused => {
                    st.pointer_inside || st.dragging || matches!(st.mode, Mode::Peek(_))
                }
            }
        };

        if !st.shown {
            // Apply initial focus state immediately before first show (zero flash).
            st.focus_visible = want_focus;
            st.focus_pending_at = None;
            st.focus_pending_target = None;
        } else if want_focus == st.focus_visible {
            st.focus_pending_at = None;
            st.focus_pending_target = None;
        } else if st.focus_pending_target != Some(want_focus) {
            let delay = if want_focus { SHOW_HYSTERESIS } else { HIDE_HYSTERESIS };
            st.focus_pending_target = Some(want_focus);
            st.focus_pending_at = Some(now + delay);
        } else if st.focus_pending_at.is_some_and(|t| now >= t) {
            st.focus_visible = want_focus;
            st.focus_pending_at = None;
            st.focus_pending_target = None;
        }

        let want_shown = settings.enabled && st.focus_visible;

        // 2. Real window hide/show (zero WebKitGTK software-rendering ghosts).
        if !want_shown {
            if st.shown {
                st.shown = false;
                st.dragging = false;
                st.last_user_move = None;
                st.peek_open_at = None;
                st.peek_close_at = None;
                st.pos_confirm_at = None;
                st.pos_confirm_target = None;
                if let Mode::Peek(edge) = st.mode {
                    st.mode = Mode::Docked(edge);
                    st.hovering_rail = false;
                }
                hide_now = true;
                mode_event_to_emit = Some(st.event_payload());
            }
        } else if !st.shown {
            let (pos, size) = compute_mode_geometry(&window, &st);
            st.shown = true;
            st.programmatic_until = now + PROGRAMMATIC_MOVE_GUARD;
            geom_update = Some((pos, size, true));
            mode_event_to_emit = Some(st.event_payload());
        } else {
            // 2b. Re-apply confirmed edge position once Mutter finishes processing a resize.
            if st.pos_confirm_at.is_some_and(|t| now >= t) {
                st.pos_confirm_at = None;
                if let Some(target) = st.pos_confirm_target.take() {
                    if !st.dragging {
                        st.programmatic_until = now + PROGRAMMATIC_MOVE_GUARD;
                        confirm_pos = Some(target);
                    }
                }
            }

            // 3. Hover-peek open delay (50ms on rail).
            if let (Mode::Docked(edge), Some(open_at)) = (st.mode, st.peek_open_at) {
                if st.hovering_rail && now >= open_at {
                    st.mode = Mode::Peek(edge);
                    st.peek_open_at = None;
                    st.peek_close_at = None;
                    st.programmatic_until = now + PROGRAMMATIC_MOVE_GUARD;
                    let (pos, size) = compute_mode_geometry(&window, &st);
                    geom_update = Some((pos, size, false));
                    mode_event_to_emit = Some(st.event_payload());
                }
            }

            // 4. Peek auto-collapse (140ms after pointer leaves card + grace margin).
            if let Mode::Peek(edge) = st.mode {
                if peek_pointer_out && !st.dragging {
                    st.pointer_inside = false;
                    if st.peek_close_at.is_none() {
                        st.peek_close_at = Some(now + PEEK_CLOSE_DELAY);
                    }
                } else if !peek_pointer_out {
                    st.peek_close_at = None;
                }
                if st.peek_close_at.is_some_and(|t| now >= t) && !st.dragging {
                    st.mode = Mode::Docked(edge);
                    st.peek_close_at = None;
                    st.hovering_rail = false;
                    st.pointer_inside = false;
                    st.programmatic_until = now + PROGRAMMATIC_MOVE_GUARD;
                    let (pos, size) = compute_mode_geometry(&window, &st);
                    geom_update = Some((pos, size, false));
                    mode_event_to_emit = Some(st.event_payload());
                }
            }

            // 5. Drag settle detection (180ms quiet after last user move).
            if st.dragging {
                if let Some(last) = st.last_user_move {
                    if now.saturating_duration_since(last) >= DRAG_SETTLE_DELAY {
                        st.dragging = false;
                        st.last_user_move = None;
                        settle_drag = true;
                    }
                }
            }
        }

        need_timer_wake = st.focus_pending_at.is_some()
            || st.peek_open_at.is_some()
            || st.peek_close_at.is_some()
            || st.pos_confirm_at.is_some()
            || st.dragging
            || (matches!(st.mode, Mode::Peek(_)) && st.shown);
    }

    if let Some(top) = set_top {
        let _ = window.set_always_on_top(top);
    }
    if hide_now {
        let _ = window.hide();
        if let Some(payload) = mode_event_to_emit {
            emit_mode(&window, payload);
        }
        return;
    }
    if let Some((pos, size, show_first)) = geom_update {
        apply_geometry_here(&window, pos, Some(size), show_first);
    } else if let Some((x, y)) = confirm_pos {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    if let Some(payload) = mode_event_to_emit {
        emit_mode(&window, payload);
    }
    if settle_drag {
        finish_user_drag(&window);
    }
    if need_timer_wake {
        send_msg(CtlMsg::RescheduleTimer);
    }
}

fn is_cursor_outside_peek(window: &WebviewWindow, edge: Edge) -> bool {
    let Ok(cursor) = window.cursor_position() else { return false };
    let Ok(pos) = window.outer_position() else { return false };
    let Ok(size) = window.outer_size() else { return false };
    let scale = window.scale_factor().unwrap_or(1.0);
    let grace = PEEK_GRACE_PX * scale;
    let mut left = pos.x as f64 - grace;
    let top = pos.y as f64 - grace;
    let mut right = pos.x as f64 + size.width as f64 + grace;
    let bottom = pos.y as f64 + size.height as f64 + grace;
    if let Some((area, _)) = active_monitor_work_area(window) {
        match edge {
            Edge::Right => right = right.max((area.x + area.w) as f64),
            Edge::Left => left = left.min(area.x as f64),
        }
    }
    cursor.x < left || cursor.x > right || cursor.y < top || cursor.y > bottom
}

fn finish_user_drag(window: &WebviewWindow) {
    let Ok(pos) = window.outer_position() else { return };
    let Ok(size) = window.outer_size() else { return };
    let Some((area, mon_name)) = active_monitor_work_area(window) else { return };
    let cursor = window.cursor_position().ok();
    let pw = size.width as i32;
    let ph = size.height as i32;
    let pad_px = (SHADOW_PAD * area.scale()).round() as i32;

    // Slam cursor within <=2px of left/right work-area edge => tuck into slim rail.
    let slam_edge = cursor.and_then(|c| {
        let cx = c.x.round() as i32;
        if cx <= area.x + SLAM_TUCK_PX {
            Some(Edge::Left)
        } else if cx >= area.x + area.w - 1 - SLAM_TUCK_PX {
            Some(Edge::Right)
        } else {
            None
        }
    });

    let (clamped_x, clamped_y) = area.clamp_pos(pos.x, pos.y, pw, ph);
    let card_left_gap = (clamped_x + pad_px) - area.x;
    let card_right_gap = (area.x + area.w) - (clamped_x + pw - pad_px);
    let snapped_x = if card_left_gap.abs() <= SNAP_PX {
        area.x
    } else if card_right_gap.abs() <= SNAP_PX {
        area.edge_x(Edge::Right, pw)
    } else {
        clamped_x
    };

    let mut geom_update: Option<(Option<(i32, i32)>, Option<(f64, f64)>)> = None;
    let mut to_emit: Option<WidgetModeEvent> = None;
    let saved: SavedGeometry;

    {
        let Ok(mut st) = state_mutex().lock() else { return };
        st.monitor_name = mon_name.clone();
        if let Some(edge) = slam_edge {
            let restore_x = match edge {
                Edge::Left => area.x + (20.0 * area.scale()).round() as i32,
                Edge::Right => area.edge_x(Edge::Right, pw) - (20.0 * area.scale()).round() as i32,
            };
            let (rx, ry) = area.clamp_pos(restore_x, clamped_y, pw, ph);
            st.floating_pos = Some((rx, ry));
            st.dock_center_y = Some(clamped_y + ph / 2);
            st.mode = Mode::Docked(edge);
            st.hovering_rail = false;
            st.peek_open_at = None;
            st.peek_close_at = None;
            st.programmatic_until = Instant::now() + PROGRAMMATIC_MOVE_GUARD;
            let (dock_pos, rail_size) = compute_mode_geometry(window, &st);
            geom_update = Some((dock_pos, Some(rail_size)));
            to_emit = Some(st.event_payload());
            saved = SavedGeometry {
                x: rx,
                y: ry,
                monitor_name: mon_name,
                edge: Some(edge),
            };
        } else {
            st.floating_pos = Some((snapped_x, clamped_y));
            st.dock_center_y = Some(clamped_y + ph / 2);
            if snapped_x != pos.x || clamped_y != pos.y {
                st.programmatic_until = Instant::now() + PROGRAMMATIC_MOVE_GUARD;
                geom_update = Some((Some((snapped_x, clamped_y)), None));
            }
            saved = SavedGeometry {
                x: snapped_x,
                y: clamped_y,
                monitor_name: mon_name,
                edge: None,
            };
        }
    }

    save_geometry(&saved);
    if let Some((p, sz)) = geom_update {
        apply_geometry_here(window, p, sz, false);
    }
    if let Some(payload) = to_emit {
        emit_mode(window, payload);
    }
}

#[tauri::command]
pub fn get_widget_mode() -> Result<WidgetModeEvent, String> {
    let st = state_mutex().lock().map_err(|e| e.to_string())?;
    Ok(st.event_payload())
}

#[tauri::command]
pub fn dock_quota_overlay(window: WebviewWindow, docked: bool) -> Result<String, String> {
    if window.label() != "quota-overlay" {
        return Err("Invalid widget window".into());
    }
    let (tx, rx) = mpsc::sync_channel::<Result<String, String>>(1);
    let win = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(dock_quota_overlay_on_main(&win, docked));
        })
        .map_err(|e| e.to_string())?;
    rx.recv()
        .map_err(|_| "Widget main-thread dispatch failed".to_string())?
}

fn dock_quota_overlay_on_main(window: &WebviewWindow, docked: bool) -> Result<String, String> {
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let (area, mon_name) =
        active_monitor_work_area(window).ok_or_else(|| "No monitor found".to_string())?;
    let pw = size.width as i32;
    let ph = size.height as i32;

    let (target_pos, target_size, payload, saved, edge_str) = {
        let mut st = state_mutex().lock().map_err(|e| e.to_string())?;
        st.monitor_name = mon_name.clone();
        st.peek_open_at = None;
        st.peek_close_at = None;
        st.hovering_rail = false;
        st.programmatic_until = Instant::now() + PROGRAMMATIC_MOVE_GUARD;

        if !docked {
            st.mode = Mode::Floating;
            let card_size = st.card_logical_size();
            let card_pw = (card_size.0 * area.scale()).round() as i32;
            let card_ph = (card_size.1 * area.scale()).round() as i32;
            let (rx, ry) = st
                .floating_pos
                .map(|(x, y)| area.clamp_pos(x, y, card_pw, card_ph))
                .unwrap_or_else(|| {
                    let x = area.x + area.w - card_pw - (16.0 * area.scale()).round() as i32;
                    let y = st.dock_center_y.unwrap_or(pos.y + ph / 2) - card_ph / 2;
                    area.clamp_pos(x, y, card_pw, card_ph)
                });
            st.floating_pos = Some((rx, ry));
            let payload = st.event_payload();
            let saved = SavedGeometry {
                x: rx,
                y: ry,
                monitor_name: mon_name,
                edge: None,
            };
            (Some((rx, ry)), card_size, payload, saved, String::new())
        } else {
            let right = pos.x + pw / 2 >= area.x + area.w / 2;
            let edge = if right { Edge::Right } else { Edge::Left };
            if matches!(st.mode, Mode::Floating) {
                let (cx, cy) = area.clamp_pos(pos.x, pos.y, pw, ph);
                st.floating_pos = Some((cx, cy));
            }
            st.dock_center_y = Some(pos.y + ph / 2);
            st.mode = Mode::Docked(edge);
            let (dock_pos, rail_size) = compute_mode_geometry(window, &st);
            let payload = st.event_payload();
            let (fx, fy) = st
                .floating_pos
                .unwrap_or_else(|| dock_pos.unwrap_or((pos.x, pos.y)));
            let saved = SavedGeometry {
                x: fx,
                y: fy,
                monitor_name: mon_name,
                edge: Some(edge),
            };
            (
                dock_pos,
                rail_size,
                payload,
                saved,
                if right { "right" } else { "left" }.to_string(),
            )
        }
    };

    save_geometry(&saved);
    apply_geometry_here(window, target_pos, Some(target_size), false);
    emit_mode(window, payload);
    send_msg(CtlMsg::Wake);
    Ok(edge_str)
}

#[tauri::command]
pub fn resize_quota_overlay(window: WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    if window.label() != "quota-overlay"
        || !width.is_finite()
        || !height.is_finite()
        || !(100.0..=800.0).contains(&width)
        || !(28.0..=1400.0).contains(&height)
    {
        return Err("Invalid widget dimensions".into());
    }
    let win = window.clone();
    window
        .run_on_main_thread(move || {
            resize_quota_overlay_on_main(&win, width, height);
        })
        .map_err(|e| e.to_string())
}

fn resize_quota_overlay_on_main(window: &WebviewWindow, width: f64, height: f64) {
    let old_pos = window.outer_position().ok();
    let old_size = window.outer_size().ok();
    let area = active_monitor_work_area(window).map(|(a, _)| a);

    let update = {
        let Ok(mut st) = state_mutex().lock() else { return };
        st.card_w = width;
        st.card_h = height;
        // Never expand the compact edge rail while tucked.
        if matches!(st.mode, Mode::Docked(_)) {
            return;
        }
        let (win_w, win_h) = st.card_logical_size();
        let next_pos = match (old_pos, old_size, area) {
            (Some(p), Some(sz), Some(a)) => {
                let scale = a.scale();
                let new_pw = (win_w * scale).round() as i32;
                let new_ph = (win_h * scale).round() as i32;
                let anchored = anchor_on_resize(
                    (p.x, p.y),
                    (sz.width as i32, sz.height as i32),
                    (new_pw, new_ph),
                    a,
                    st.mode,
                );
                if matches!(st.mode, Mode::Floating) {
                    st.floating_pos = Some(anchored);
                }
                if anchored != (p.x, p.y) {
                    st.programmatic_until = Instant::now() + PROGRAMMATIC_MOVE_GUARD;
                    Some(anchored)
                } else {
                    None
                }
            }
            _ => None,
        };
        ((win_w, win_h), next_pos)
    };

    apply_geometry_here(window, update.1, Some(update.0), false);
}

#[tauri::command]
pub fn widget_pointer_state(window: WebviewWindow, state: String) -> Result<(), String> {
    if window.label() != "quota-overlay" {
        return Err("Invalid widget window".into());
    }
    let now = Instant::now();
    let mut emit_now: Option<WidgetModeEvent> = None;

    {
        let mut st = state_mutex().lock().map_err(|e| e.to_string())?;
        match state.as_str() {
            "enter_card" => {
                st.pointer_inside = true;
                st.peek_close_at = None;
            }
            "leave_card" => {
                st.pointer_inside = false;
                if matches!(st.mode, Mode::Peek(_)) && !st.dragging {
                    st.peek_close_at = Some(now + PEEK_CLOSE_DELAY);
                }
            }
            "enter_rail" => {
                st.pointer_inside = true;
                st.hovering_rail = true;
                if matches!(st.mode, Mode::Docked(_)) {
                    st.peek_open_at = Some(now + PEEK_OPEN_DELAY);
                }
            }
            "leave_rail" => {
                st.hovering_rail = false;
                if matches!(st.mode, Mode::Docked(_)) {
                    st.pointer_inside = false;
                    st.peek_open_at = None;
                }
            }
            "drag_start" => {
                st.dragging = true;
                st.last_user_move = Some(now);
                st.peek_open_at = None;
                st.peek_close_at = None;
                if matches!(st.mode, Mode::Peek(_)) {
                    st.mode = Mode::Floating;
                    emit_now = Some(st.event_payload());
                }
            }
            _ => return Err(format!("Unknown widget pointer state: {state}")),
        }
    }

    if let Some(payload) = emit_now {
        emit_mode(&window, payload);
    }
    send_msg(CtlMsg::Wake);
    Ok(())
}

// ---------------- Focus tracking (event-driven X11 + Wayland-safe fallback) ----------------

pub fn matches_widget_app(class: &str, mode: &str) -> bool {
    let class = class.to_ascii_lowercase();
    let t3 = class.contains("t3-code") || class.contains("t3 code") || class.contains("t3code");
    let codex = (class.contains("codex") && !class.contains("switcher")) || class.contains("chatgpt");
    match mode {
        "t3" => t3,
        "codex" => codex,
        "either" => t3 || codex,
        _ => false,
    }
}

#[cfg(target_os = "linux")]
fn classify_xid(id: &str, mode: &str) -> FocusSignal {
    let id = id.trim().trim_end_matches(',');
    if id.is_empty() || id == "0x0" {
        if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            return FocusSignal::Unknown;
        }
        return FocusSignal::Unfocused;
    }
    let Ok(out) = Command::new("xprop").args(["-id", id, "WM_CLASS"]).output() else {
        return FocusSignal::Unknown;
    };
    if !out.status.success() {
        return FocusSignal::Unfocused;
    }
    let class = String::from_utf8_lossy(&out.stdout);
    if matches_widget_app(&class, mode) {
        return FocusSignal::Focused;
    }
    if let Ok(name) = Command::new("xprop").args(["-id", id, "_NET_WM_NAME"]).output() {
        if String::from_utf8_lossy(&name.stdout).contains("Codex Quota") {
            return FocusSignal::Focused;
        }
    }
    FocusSignal::Unfocused
}

#[cfg(target_os = "linux")]
fn parse_active_window_id(line: &str) -> Option<&str> {
    let rhs = line.split('#').nth(1)?;
    let token = rhs.split_whitespace().next()?.trim_end_matches(',');
    if token.starts_with("0x") {
        Some(token)
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn query_focus_once(mode: &str) -> FocusSignal {
    let Ok(out) = Command::new("xprop")
        .args(["-root", "_NET_ACTIVE_WINDOW"])
        .output()
    else {
        return FocusSignal::Unknown;
    };
    if !out.status.success() {
        return FocusSignal::Unknown;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let Some(id) = parse_active_window_id(&stdout) else {
        return FocusSignal::Unknown;
    };
    classify_xid(id, mode)
}

#[cfg(not(target_os = "linux"))]
fn query_focus_once(_mode: &str) -> FocusSignal {
    FocusSignal::Unknown
}

fn recompute_focus_now(app: &AppHandle) {
    let mode = app
        .state::<crate::AppState>()
        .store
        .lock()
        .map(|s| s.settings.widget.visibility.clone())
        .unwrap_or_else(|_| "t3".into());
    let sig = if mode == "always" {
        FocusSignal::Focused
    } else {
        query_focus_once(&mode)
    };
    if let Ok(mut st) = state_mutex().lock() {
        st.focus_raw = sig;
    }
}

#[cfg(target_os = "linux")]
fn run_linux_focus_watcher(app: AppHandle, tx: Sender<CtlMsg>) {
    let mut backoff = Duration::from_millis(500);
    loop {
        let mode_now = || {
            app.state::<crate::AppState>()
                .store
                .lock()
                .map(|s| s.settings.widget.visibility.clone())
                .unwrap_or_else(|_| "t3".into())
        };
        let _ = tx.send(CtlMsg::FocusChanged(query_focus_once(&mode_now())));

        let spawned = Command::new("stdbuf")
            .args(["-oL", "xprop", "-root", "-spy", "_NET_ACTIVE_WINDOW"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        let Ok(mut child) = spawned else {
            let _ = tx.send(CtlMsg::FocusChanged(FocusSignal::Unknown));
            thread::sleep(backoff);
            backoff = (backoff * 2).min(Duration::from_secs(10));
            continue;
        };
        backoff = Duration::from_millis(500);
        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                let sig = match parse_active_window_id(&line) {
                    Some(id) => classify_xid(id, &mode_now()),
                    None => FocusSignal::Unknown,
                };
                if tx.send(CtlMsg::FocusChanged(sig)).is_err() {
                    let _ = child.kill();
                    return;
                }
            }
        }
        let _ = child.wait();
        thread::sleep(backoff);
        backoff = (backoff * 2).min(Duration::from_secs(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_geometry_parses_both_new_object_and_legacy_tuple() {
        let legacy = parse_saved_geometry(br"[1200, 340]").unwrap();
        assert_eq!(legacy, SavedGeometry { x: 1200, y: 340, monitor_name: None, edge: None });
        let modern = parse_saved_geometry(br#"{"x":100,"y":200,"monitor_name":"DP-1","edge":"right"}"#).unwrap();
        assert_eq!(modern.edge, Some(Edge::Right));
        assert_eq!(modern.monitor_name.as_deref(), Some("DP-1"));
    }

    #[test]
    fn anchor_on_resize_grows_inward_near_right_and_bottom_edges() {
        let area = WorkArea { x: 0, y: 32, w: 1920, h: 1048, scale_milli: 1000 };
        let pos = anchor_on_resize((1690, 860), (220, 200), (240, 260), area, Mode::Floating);
        assert_eq!(pos, (1670, 800));
        let docked = anchor_on_resize((1700, 200), (220, 200), (240, 260), area, Mode::Docked(Edge::Right));
        assert_eq!(docked, (1680, 200));
    }

    #[test]
    fn docked_mode_uses_compact_rail_window_size() {
        let mut st = WidgetState::new(None);
        st.card_w = 160.0;
        st.card_h = 300.0;
        assert_eq!(st.target_logical_size(), (168.0, 308.0));
        st.mode = Mode::Docked(Edge::Right);
        assert_eq!(st.target_logical_size(), (RAIL_W, RAIL_H));
        st.mode = Mode::Peek(Edge::Right);
        assert_eq!(st.target_logical_size(), (168.0, 308.0));
    }

    #[test]
    fn matches_widget_app_identifies_t3_and_codex_without_switcher() {
        assert!(matches_widget_app("WM_CLASS = \"t3-code\", \"T3 Code\"", "t3"));
        assert!(!matches_widget_app("codex-switcher", "codex"));
        assert!(!matches_widget_app("firefox", "either"));
        assert!(matches_widget_app("Codex", "either"));
        assert!(!matches_widget_app("Codex", "t3"));
    }
}
