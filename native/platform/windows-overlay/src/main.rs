#![windows_subsystem = "windows"]

#[path = "../../desktop.rs"]
mod desktop;
mod floating;
mod gfx;

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::mem::size_of;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use vixi_protocol::{
    CursorAction, CursorMessage, OverlayCommand, OverlayEvent, OverlayState, OverlayStrings,
    RawOverlayCommand,
};
use windows::core::{w, HSTRING};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F;
use windows::Win32::Graphics::Direct2D::D2D1_ROUNDED_RECT;
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAK, DWMWA_CLOAKED,
    DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT};
use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BeginDeferWindowPos, CreateWindowExW, DefWindowProcW, DeferWindowPos,
    DestroyWindow, DispatchMessageW, EndDeferWindowPos, GetMessageW, GetWindow, GetWindowLongPtrW,
    GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, KillTimer,
    PostMessageW, PostQuitMessage, RegisterClassW, SetTimer, SetWindowLongPtrW, SetWindowPos,
    ShowWindow, SystemParametersInfoW, TranslateMessage, ASFW_ANY, EVENT_OBJECT_CLOAKED,
    EVENT_OBJECT_HIDE, EVENT_OBJECT_LOCATIONCHANGE, EVENT_SYSTEM_MINIMIZESTART, GWL_EXSTYLE,
    GW_HWNDPREV, GW_OWNER, HWND_TOP, MA_NOACTIVATE, MSG, SPI_GETCLIENTAREAANIMATION,
    SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSENDCHANGING, SWP_NOSIZE, SWP_NOZORDER,
    SW_HIDE, SW_SHOWNOACTIVATE, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_APP,
    WM_DISPLAYCHANGE, WM_DPICHANGED, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE,
    WM_RBUTTONUP, WM_SETTINGCHANGE, WM_TIMER, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP,
};

use crate::gfx::{with_alpha, BrandColors, Gfx};

const WM_VIXI_CMD: u32 = WM_APP + 10;
const WM_VIXI_EOF: u32 = WM_APP + 11;
const WM_MOUSELEAVE: u32 = 0x02A3;
const TIMER_TICK: usize = 1;

const REST_INSET: f32 = 24.0;
const ARROW_REACH: f32 = 18.0;
const NARROW_WIDTH: f32 = 800.0;
const BAR_CLEARANCE: f32 = 60.0;
const COMPACT_AFTER: Duration = Duration::from_secs(9);

#[derive(Clone, Copy)]
struct WinRect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

impl PartialEq for WinRect {
    fn eq(&self, other: &Self) -> bool {
        self.x == other.x && self.y == other.y && self.w == other.w && self.h == other.h
    }
}

#[derive(Clone)]
struct HitButton {
    action: &'static str,
    rect: D2D_RECT_F,
    label: String,
    danger: bool,
}

struct CursorAnim {
    shown: bool,
    resting: bool,
    opacity: f32,
    target_opacity: f32,
    fade_start: Instant,
    fade_dur: f32,

    from_x: f32,
    from_y: f32,
    to_x: f32,
    to_y: f32,
    move_start: Instant,
    move_dur: f32,
    move_linear: bool,

    action: CursorAction,
    label: String,
    /// What the agent does without a place for it. The cursor says so again when it is back from one.
    status: Option<(CursorAction, String)>,
    up: bool,
    click_at: Option<Instant>,
    second_click_at: Option<Instant>,
    drag_to: Option<(f32, f32, f32)>,
    drag_start_at: Option<Instant>,
    return_at: Option<Instant>,
    hide_at: Option<Instant>,
}

impl CursorAnim {
    fn new() -> Self {
        let now = Instant::now();
        Self {
            shown: false,
            resting: true,
            opacity: 0.0,
            target_opacity: 0.0,
            fade_start: now,
            fade_dur: 0.0,
            from_x: 0.0,
            from_y: 0.0,
            to_x: 0.0,
            to_y: 0.0,
            move_start: now,
            move_dur: 0.0,
            move_linear: false,
            action: CursorAction::Move,
            label: String::new(),
            status: None,
            up: false,
            click_at: None,
            second_click_at: None,
            drag_to: None,
            drag_start_at: None,
            return_at: None,
            hide_at: None,
        }
    }

    fn rest_point(w: f32, h: f32) -> (f32, f32) {
        let x = (w - REST_INSET - ARROW_REACH).max(0.0);
        let y = (h - REST_INSET - ARROW_REACH - if w < NARROW_WIDTH { BAR_CLEARANCE } else { 0.0 })
            .max(0.0);
        (x, y)
    }

    fn current_pos(&self, now: Instant) -> (f32, f32) {
        if self.move_dur <= 0.0 {
            return (self.to_x, self.to_y);
        }
        let t = (now.duration_since(self.move_start).as_secs_f32() / self.move_dur).clamp(0.0, 1.0);
        let e = if self.move_linear {
            t
        } else {
            ease_out_cubic(t)
        };
        (
            self.from_x + (self.to_x - self.from_x) * e,
            self.from_y + (self.to_y - self.from_y) * e,
        )
    }

    fn current_opacity(&self, now: Instant) -> f32 {
        if self.fade_dur <= 0.0 {
            return self.target_opacity;
        }
        let t = (now.duration_since(self.fade_start).as_secs_f32() / self.fade_dur).clamp(0.0, 1.0);
        self.opacity + (self.target_opacity - self.opacity) * ease_out_cubic(t)
    }

    fn show(&mut self, msg: CursorMessage, w: f32, h: f32, reduced_motion: bool) -> u32 {
        let now = Instant::now();
        let cur_op = self.current_opacity(now);
        let appearing = !self.shown || cur_op < 0.05;
        let (rx, ry) = Self::rest_point(w, h);
        if appearing {
            self.from_x = rx;
            self.from_y = ry;
            self.to_x = rx;
            self.to_y = ry;
            self.move_dur = 0.0;
            self.shown = true;
            self.opacity = cur_op;
            self.target_opacity = 1.0;
            self.fade_start = now;
            self.fade_dur = if reduced_motion { 0.1 } else { 0.24 };
        }
        self.click_at = None;
        self.second_click_at = None;
        self.drag_to = None;
        self.drag_start_at = None;
        self.return_at = None;
        self.hide_at = None;
        self.action = msg.action;
        self.label = msg.label.chars().take(120).collect();
        self.up = msg.up;

        let Some(pt) = msg.at else {
            self.status = Some((self.action, self.label.clone()));
            self.resting = true;
            let (cx, cy) = self.current_pos(now);
            let dist = (rx - cx).hypot(ry - cy);
            let secs = if reduced_motion || dist < 2.0 {
                0.0
            } else {
                (0.26 + dist * 0.00035).clamp(0.26, 0.45)
            };
            self.from_x = cx;
            self.from_y = cy;
            self.to_x = rx;
            self.to_y = ry;
            self.move_start = now;
            self.move_dur = secs;
            self.move_linear = false;
            self.hide_at = Some(now + Duration::from_secs_f32(secs + 3.0));
            return (secs * 1000.0).round() as u32;
        };

        self.resting = false;
        let tx = (pt.x as f32).clamp(0.0, (w - 2.0).max(0.0));
        let ty = (pt.y as f32).clamp(0.0, (h - 2.0).max(0.0));
        let (cx, cy) = self.current_pos(now);

        if msg.live {
            self.from_x = cx;
            self.from_y = cy;
            self.to_x = tx;
            self.to_y = ty;
            self.move_start = now;
            self.move_dur = if appearing || reduced_motion {
                0.0
            } else {
                1.0 / 60.0
            };
            self.move_linear = true;
            self.return_at = Some(now + Duration::from_millis(900));
            return 0;
        }

        let dist = (tx - cx).hypot(ty - cy);
        let mut secs = if reduced_motion || dist < 2.0 {
            0.0
        } else {
            (0.26 + dist * 0.00035).clamp(0.26, 0.45)
        };
        self.from_x = cx;
        self.from_y = cy;
        self.to_x = tx;
        self.to_y = ty;
        self.move_start = now;
        self.move_dur = secs;
        self.move_linear = false;

        if matches!(
            msg.action,
            CursorAction::Click | CursorAction::Dblclick | CursorAction::Rightclick
        ) {
            if secs == 0.0 && !reduced_motion {
                secs = 0.08;
            }
            self.click_at = Some(now + Duration::from_secs_f32(secs));
            if msg.action == CursorAction::Dblclick {
                self.second_click_at = Some(now + Duration::from_secs_f32(secs + 0.17));
            }
        }
        let mut lasts = if msg.action == CursorAction::Dblclick {
            0.17
        } else {
            0.0
        };
        if msg.action == CursorAction::Drag {
            if let Some(to) = msg.to {
                let dtx = (to.x as f32).clamp(0.0, (w - 2.0).max(0.0));
                let dty = (to.y as f32).clamp(0.0, (h - 2.0).max(0.0));
                let leg = (msg.ms as f32).clamp(0.0, 10_000.0) / 1000.0;
                self.drag_to = Some((dtx, dty, leg));
                self.drag_start_at = Some(now + Duration::from_secs_f32(secs + 0.17));
                lasts = 0.17 + leg;
            }
        }
        self.return_at = Some(now + Duration::from_secs_f32(secs + lasts + 0.6));
        (secs * 1000.0).round() as u32
    }

    fn hide(&mut self, now: Instant, reduced_motion: bool) {
        self.status = None;
        self.click_at = None;
        self.second_click_at = None;
        self.drag_to = None;
        self.drag_start_at = None;
        self.return_at = None;
        self.hide_at = None;
        if !self.shown {
            return;
        }
        self.opacity = self.current_opacity(now);
        self.target_opacity = 0.0;
        self.fade_start = now;
        self.fade_dur = if reduced_motion { 0.1 } else { 0.25 };
        self.shown = false;
    }

    fn tick(&mut self, now: Instant, w: f32, h: f32, working: &str, reduced_motion: bool) -> bool {
        let mut animating = false;
        if let Some(ds) = self.drag_start_at {
            if now >= ds {
                self.drag_start_at = None;
                if let Some((dtx, dty, leg)) = self.drag_to.take() {
                    let (cx, cy) = self.current_pos(now);
                    self.from_x = cx;
                    self.from_y = cy;
                    self.to_x = dtx;
                    self.to_y = dty;
                    self.move_start = now;
                    self.move_dur = leg;
                    self.move_linear = true;
                }
            }
            animating = true;
        }
        if let Some(ret) = self.return_at {
            if now >= ret {
                self.return_at = None;
                self.resting = true;
                let (cx, cy) = self.current_pos(now);
                let (rx, ry) = Self::rest_point(w, h);
                let dist = (rx - cx).hypot(ry - cy);
                let secs = if reduced_motion || dist < 2.0 {
                    0.0
                } else {
                    (0.26 + dist * 0.00035).clamp(0.26, 0.45)
                };
                self.from_x = cx;
                self.from_y = cy;
                self.to_x = rx;
                self.to_y = ry;
                self.move_start = now;
                self.move_dur = secs;
                self.move_linear = false;
                (self.action, self.label) = self
                    .status
                    .clone()
                    .unwrap_or((CursorAction::Move, working.to_string()));
                if !matches!(self.action, CursorAction::Type | CursorAction::Scroll) {
                    self.action = CursorAction::Move;
                }
                self.hide_at = Some(now + Duration::from_secs_f32(secs + 3.0));
            }
            animating = true;
        }
        if let Some(hide) = self.hide_at {
            if now >= hide {
                self.hide(now, reduced_motion);
            }
            animating = true;
        }
        if self.move_dur > 0.0 && now.duration_since(self.move_start).as_secs_f32() < self.move_dur
        {
            animating = true;
        }
        if self.fade_dur > 0.0 {
            // Paint the final opacity once, even when a late tick missed the end of the fade.
            if now.duration_since(self.fade_start).as_secs_f32() >= self.fade_dur {
                self.fade_dur = 0.0;
            }
            animating = true;
        }
        if let Some(c) = self.click_at {
            if now.duration_since(c).as_secs_f32() < 0.7 || now < c {
                animating = true;
            } else {
                self.click_at = None;
            }
        }
        if let Some(c) = self.second_click_at {
            if now.duration_since(c).as_secs_f32() < 0.7 || now < c {
                animating = true;
            } else {
                self.second_click_at = None;
            }
        }
        if self.shown
            && matches!(
                self.action,
                CursorAction::Type | CursorAction::Scroll | CursorAction::Hover
            )
        {
            animating = true;
        }
        animating
    }
}

fn ease_out_cubic(t: f32) -> f32 {
    1.0 - (1.0 - t).powi(3)
}

struct SessionOverlay {
    target_hwnd: HWND,
    location_hook: Option<HWINEVENTHOOK>,
    glass_hwnd: HWND,
    bar_hwnd: HWND,
    banner_hwnd: HWND,
    state: OverlayState,
    app: String,
    compact: bool,
    compact_at: Option<Instant>,
    bar_hovered: bool,
    hovered_btn: Option<usize>,
    bar_buttons: Vec<HitButton>,
    bar_rect: WinRect,
    handoff_msg: Option<String>,
    banner_hovered_btn: bool,
    banner_btn_rect: Option<D2D_RECT_F>,
    banner_rect: WinRect,
    bounds: Option<WinRect>,
    reveal_at: Option<Instant>,
    cursor: CursorAnim,
    dirty_glass: bool,
    dirty_bar: bool,
    dirty_banner: bool,
}

struct AppState {
    desktops: Option<IVirtualDesktopManager>,
    gfx: Gfx,
    strings: OverlayStrings,
    interactive: bool,
    sessions: HashMap<u64, SessionOverlay>,
    hwnd_to_window: HashMap<usize, (u64, SurfaceKind)>,
    stdout: Arc<Mutex<io::Stdout>>,
    cmd_rx: mpsc::Receiver<OverlayCommand>,
    floating: floating::Floating,
    reduced_motion: bool,
    last_reconcile: Instant,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SurfaceKind {
    Bar,
    Banner,
}

// The hooks and windows run on the UI thread. COM can pump messages even
// inside a desktop check. Finish the current borrow, then read fresh bounds.
struct Dispatch<T> {
    state: RefCell<Option<T>>,
    changed: Cell<bool>,
}

impl<T> Dispatch<T> {
    const fn new() -> Self {
        Self {
            state: RefCell::new(None),
            changed: Cell::new(false),
        }
    }

    fn run<R>(&self, work: impl FnOnce(&mut T) -> R, tick: fn(&mut T)) -> Option<R> {
        let Ok(mut slot) = self.state.try_borrow_mut() else {
            self.changed.set(true);
            return None;
        };
        let app = slot.as_mut()?;
        let result = work(app);
        while self.changed.replace(false) {
            tick(app);
        }
        Some(result)
    }
}

thread_local! {
    static APP: Dispatch<AppState> = const { Dispatch::new() };
}

fn with_app<R>(work: impl FnOnce(&mut AppState) -> R) -> Option<R> {
    APP.with(|ui| ui.run(work, AppState::tick))
}

#[test]
fn changes_during_work_run_one_more_tick() {
    let ui = Dispatch::new();
    ui.state.replace(Some(0));
    let tick = |n: &mut i32| *n += 1;
    ui.run(
        |n| {
            assert!(ui.run(tick, tick).is_none());
            assert!(ui.run(tick, tick).is_none());
            assert_eq!(*n, 0);
        },
        tick,
    );
    assert_eq!(ui.state.take(), Some(1));
}

fn emit_event(out: &Mutex<io::Stdout>, ev: &OverlayEvent) {
    if let Ok(line) = serde_json::to_string(ev) {
        if let Ok(mut g) = out.lock() {
            let _ = writeln!(g, "{line}");
            let _ = g.flush();
        }
    }
}

/// For what the user has clicked on. Windows lets the process that was clicked on say who may come to the front, and the one
/// that then raises the window is another.
fn emit_click(out: &Mutex<io::Stdout>, ev: &OverlayEvent) {
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
    }
    emit_event(out, ev);
}

fn query_bounds(hwnd: HWND) -> Option<WinRect> {
    if !unsafe { IsWindow(hwnd).as_bool() } {
        return None;
    }
    let mut cloaked: u32 = 0;
    let known = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut _,
            size_of::<u32>() as u32,
        )
    };
    if known.is_err()
        || !unsafe { IsWindowVisible(hwnd).as_bool() }
        || unsafe { IsIconic(hwnd).as_bool() }
        || cloaked != 0
    {
        return Some(WinRect {
            x: 0,
            y: 0,
            w: 0,
            h: 0,
        });
    }
    let mut rect = RECT::default();
    let ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut _,
            size_of::<RECT>() as u32,
        )
        .is_ok()
    };
    if !ok && unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
        return None;
    }
    Some(WinRect {
        x: rect.left,
        y: rect.top,
        w: (rect.right - rect.left).max(0),
        h: (rect.bottom - rect.top).max(0),
    })
}

fn is_reduced_motion() -> bool {
    let mut anim: i32 = 1;
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            Some(&mut anim as *mut i32 as *mut _),
            Default::default(),
        )
        .is_ok()
    };
    ok && anim == 0
}

fn create_layered_window(class: windows::core::PCWSTR, transparent: bool, owner: HWND) -> HWND {
    let hinst = unsafe { GetModuleHandleW(None) }.unwrap_or_default();
    let ex = WS_EX_LAYERED
        | WS_EX_NOACTIVATE
        | WS_EX_TOOLWINDOW
        | if transparent {
            WS_EX_TRANSPARENT
        } else {
            Default::default()
        };
    let title = if owner.0.is_null() {
        HSTRING::new()
    } else {
        HSTRING::from(format!("vixi:{}", owner.0 as usize))
    };
    unsafe {
        CreateWindowExW(
            ex, class, &title, WS_POPUP, 0, 0, 1, 1, owner, None, hinst, None,
        )
        .unwrap_or_default()
    }
}

fn set_window_clickthrough(hwnd: HWND, clickthrough: bool) {
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let next = if clickthrough {
            ex | WS_EX_TRANSPARENT.0
        } else {
            ex & !WS_EX_TRANSPARENT.0
        };
        if next != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next as isize);
        }
    }
}

fn place_above_target(target: HWND, surfaces: &[HWND]) {
    unsafe {
        // Walk upward (GW_HWNDPREV) from `target`, skipping our own overlay HWNDs so we anchor
        // directly below the first external window above `target` (never against our own glass/bar).
        let self_pid = std::process::id();
        let mut cur = target;
        let mut anchor = HWND_TOP;
        for _ in 0..64 {
            match GetWindow(cur, GW_HWNDPREV) {
                Ok(prev) if !prev.0.is_null() => {
                    let mut pid = 0u32;
                    GetWindowThreadProcessId(prev, Some(&mut pid));
                    if pid != self_pid && !surfaces.contains(&prev) {
                        anchor = prev;
                        break;
                    }
                    cur = prev;
                }
                _ => {
                    anchor = HWND_TOP;
                    break;
                }
            }
        }
        let mut prev = anchor;
        for &surf in surfaces {
            if surf.0.is_null() {
                continue;
            }
            let _ = SetWindowPos(
                surf,
                prev,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            );
            prev = surf;
        }
    }
}

impl SessionOverlay {
    // During a move the pixels are unchanged. Move the entire stack in one
    // transaction so a capture can never see the bar one step behind the glass.
    fn translate(&mut self, from: WinRect, to: WinRect) -> windows::core::Result<()> {
        let (dx, dy) = (to.x - from.x, to.y - from.y);
        let flags = SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSENDCHANGING;
        unsafe {
            let mut batch = BeginDeferWindowPos(3)?;
            for (hwnd, rect) in [
                (self.glass_hwnd, from),
                (self.bar_hwnd, self.bar_rect),
                (self.banner_hwnd, self.banner_rect),
            ] {
                if hwnd == self.banner_hwnd && self.handoff_msg.is_none() {
                    continue;
                }
                batch = DeferWindowPos(batch, hwnd, None, rect.x + dx, rect.y + dy, 0, 0, flags)?;
            }
            EndDeferWindowPos(batch)?;
        }
        for rect in [&mut self.bar_rect, &mut self.banner_rect] {
            rect.x += dx;
            rect.y += dy;
        }
        Ok(())
    }

    fn follow(&mut self, b: WinRect, now: Instant) {
        if let Some(old) = self.bounds.replace(b) {
            if old == b {
                return;
            }
            if self.reveal_at.is_none()
                && old.w == b.w
                && old.h == b.h
                && self.translate(old, b).is_ok()
            {
                return;
            }
        } else {
            // DWM reports the final bounds at the start of a restore animation.
            // Only a returning owner needs time to reach them.
            self.reveal_at = Some(now + Duration::from_millis(250));
        }
        self.dirty_glass = true;
        self.dirty_bar = true;
        self.dirty_banner = true;
    }

    fn paint(
        &mut self,
        gfx: &Gfx,
        strings: &OverlayStrings,
        b: WinRect,
        now: Instant,
        reduced: bool,
    ) {
        if self.dirty_bar {
            self.dirty_bar = false;
            let old = self.bar_rect;
            render_bar(gfx, self, b, strings);
            self.dirty_glass |= old != self.bar_rect;
        }
        if self.dirty_glass {
            self.dirty_glass = false;
            render_glass(gfx, self, b, now, reduced);
        }
        if self.dirty_banner {
            self.dirty_banner = false;
            if self.handoff_msg.is_some() {
                render_banner(gfx, self, b, strings);
            } else {
                unsafe {
                    let _ = ShowWindow(self.banner_hwnd, SW_HIDE);
                }
            }
        }
    }

    fn cloak(&self, on: bool) {
        let value = i32::from(on);
        for h in [self.glass_hwnd, self.bar_hwnd, self.banner_hwnd] {
            unsafe {
                let _ = DwmSetWindowAttribute(h, DWMWA_CLOAK, (&value as *const i32).cast(), 4);
            }
        }
    }

    fn hide(&mut self) {
        let panels = [self.glass_hwnd, self.bar_hwnd, self.banner_hwnd];
        if self.bounds.take().is_none()
            && !panels
                .iter()
                .any(|&h| unsafe { IsWindowVisible(h).as_bool() })
        {
            return;
        }
        // Windows may restore an owned popup itself, before its owner has
        // finished animating. Keep it cloaked even if its visible bit is set.
        self.cloak(true);
        // Withdraw the entire stack in one window-manager transaction. Hiding
        // the glass and the bar separately can leave just the bar on screen.
        let flags = SWP_HIDEWINDOW
            | SWP_NOSENDCHANGING
            | SWP_NOACTIVATE
            | SWP_NOZORDER
            | SWP_NOMOVE
            | SWP_NOSIZE;
        unsafe {
            let hidden = BeginDeferWindowPos(3).and_then(|mut batch| {
                for h in panels {
                    batch = DeferWindowPos(batch, h, None, 0, 0, 0, 0, flags)?;
                }
                EndDeferWindowPos(batch)
            });
            if hidden.is_err() {
                for h in panels {
                    let _ = ShowWindow(h, SW_HIDE);
                }
            }
        }
    }
}

fn watch(event: u32, pid: u32, thread: u32) -> HWINEVENTHOOK {
    unsafe {
        SetWinEventHook(
            event,
            event,
            None,
            Some(window_changed),
            pid,
            thread,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        )
    }
}

// DWM cloaks owned popups with their owner. A plain ShowWindow(SW_HIDE)
// does not, so also withdraw them on the visibility event, before the next tick.
unsafe extern "system" fn window_changed(
    hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    object: i32,
    _: i32,
    _: u32,
    _: u32,
) {
    if object != 0 || hwnd.0.is_null() {
        return;
    }
    with_app(|app| {
        if let Some(session) = app.sessions.get_mut(&(hwnd.0 as u64)) {
            if event != EVENT_OBJECT_LOCATIONCHANGE {
                session.hide();
            } else if session.location_hook == Some(hook)
                && session.bounds.is_some()
                && session.reveal_at.is_none()
            {
                // Follow just this owner, without waiting for the next timer tick.
                let Some(b) = query_bounds(hwnd).filter(|b| b.w > 0 && b.h > 0) else {
                    session.hide();
                    return;
                };
                let now = Instant::now();
                session.follow(b, now);
                session.paint(&app.gfx, &app.strings, b, now, app.reduced_motion);
            }
        }
    });
}

fn on_desktop(desktops: &Option<IVirtualDesktopManager>, hwnd: HWND) -> bool {
    desktops
        .as_ref()
        .and_then(|manager| unsafe { manager.IsWindowOnCurrentVirtualDesktop(hwnd).ok() })
        .is_some_and(|here| here.as_bool())
}

impl AppState {
    fn handle_cmd(&mut self, cmd: RawOverlayCommand) {
        match cmd.op.as_str() {
            "strings" => {
                if let Some(s) = cmd.strings {
                    self.strings = s;
                    for sess in self.sessions.values_mut() {
                        sess.dirty_bar = true;
                        sess.dirty_banner = true;
                    }
                }
            }
            "interactive" => {
                if let Some(on) = cmd.on {
                    self.interactive = on;
                    self.floating.interactive(on);
                    for sess in self.sessions.values() {
                        set_window_clickthrough(sess.bar_hwnd, !on);
                        set_window_clickthrough(sess.banner_hwnd, !on);
                    }
                }
            }
            "set" => {
                let Some(wid) = cmd.window_id else { return };
                let state = cmd.state.unwrap_or(OverlayState::Active);
                let app = cmd.app.unwrap_or_default();
                let reduced_motion = self.reduced_motion;
                let sess = self.ensure_session(wid, &app);
                sess.app = app;
                sess.state = state;
                if state != OverlayState::Active {
                    sess.cursor.hide(Instant::now(), reduced_motion);
                }
                sess.compact = state == OverlayState::Idle;
                sess.compact_at = if state == OverlayState::Active {
                    Some(Instant::now() + COMPACT_AFTER)
                } else {
                    None
                };
                sess.dirty_glass = true;
                sess.dirty_bar = true;
            }
            "cursor" => {
                let Some(wid) = cmd.window_id else { return };
                let Some(cur) = cmd.cursor else { return };
                let (ms, visible) = if let Some(sess) = self.sessions.get_mut(&wid) {
                    let b = query_bounds(sess.target_hwnd).unwrap_or(WinRect {
                        x: 0,
                        y: 0,
                        w: 0,
                        h: 0,
                    });
                    // Every new call wakes the window before sending its first cursor step.
                    let visible = sess.state == OverlayState::Active
                        && b.w > 0
                        && b.h > 0
                        && on_desktop(&self.desktops, sess.target_hwnd);
                    let ms = if visible {
                        sess.cursor
                            .show(cur, b.w as f32, b.h as f32, self.reduced_motion)
                    } else {
                        0
                    };
                    sess.dirty_glass = true;
                    (ms, visible)
                } else {
                    (0, false)
                };
                if let Some(id) = cmd.id {
                    emit_event(&self.stdout, &OverlayEvent::Cursor { id, ms, visible });
                }
            }
            "handoff" => {
                let Some(wid) = cmd.window_id else { return };
                if let Some(sess) = self.sessions.get_mut(&wid) {
                    sess.handoff_msg = if cmd.open == Some(false) {
                        None
                    } else {
                        Some(cmd.message.unwrap_or_default())
                    };
                    sess.dirty_banner = true;
                }
            }
            "remove" => {
                if let Some(wid) = cmd.window_id {
                    self.remove_session(wid);
                }
            }
            _ => {}
        }
    }

    fn ensure_session(&mut self, wid: u64, app: &str) -> &mut SessionOverlay {
        if !self.sessions.contains_key(&wid) {
            let target_hwnd = HWND(wid as usize as *mut _);
            // Location events include every mouse move and caret blink. Never
            // subscribe globally, even if the target has just disappeared.
            let mut pid = 0;
            let thread = unsafe { GetWindowThreadProcessId(target_hwnd, Some(&mut pid)) };
            let location_hook =
                (thread != 0 && pid != 0).then(|| watch(EVENT_OBJECT_LOCATIONCHANGE, pid, thread));
            // Owned popups inherit the target's DWM cloaking and minimize with it.
            let glass_hwnd = create_layered_window(w!("VixiOverlayGlass"), true, target_hwnd);
            let bar_hwnd =
                create_layered_window(w!("VixiOverlayBar"), !self.interactive, target_hwnd);
            let banner_hwnd =
                create_layered_window(w!("VixiOverlayBar"), !self.interactive, target_hwnd);
            self.hwnd_to_window
                .insert(bar_hwnd.0 as usize, (wid, SurfaceKind::Bar));
            self.hwnd_to_window
                .insert(banner_hwnd.0 as usize, (wid, SurfaceKind::Banner));
            self.sessions.insert(
                wid,
                SessionOverlay {
                    target_hwnd,
                    location_hook,
                    glass_hwnd,
                    bar_hwnd,
                    banner_hwnd,
                    state: OverlayState::Active,
                    app: app.to_string(),
                    compact: false,
                    compact_at: Some(Instant::now() + COMPACT_AFTER),
                    bar_hovered: false,
                    hovered_btn: None,
                    bar_buttons: Vec::new(),
                    bar_rect: WinRect {
                        x: 0,
                        y: 0,
                        w: 0,
                        h: 0,
                    },
                    handoff_msg: None,
                    banner_hovered_btn: false,
                    banner_btn_rect: None,
                    banner_rect: WinRect {
                        x: 0,
                        y: 0,
                        w: 0,
                        h: 0,
                    },
                    bounds: None,
                    reveal_at: None,
                    cursor: CursorAnim::new(),
                    dirty_glass: true,
                    dirty_bar: true,
                    dirty_banner: true,
                },
            );
        }
        self.sessions.get_mut(&wid).unwrap()
    }

    fn remove_session(&mut self, wid: u64) {
        if let Some(sess) = self.sessions.remove(&wid) {
            self.hwnd_to_window.remove(&(sess.bar_hwnd.0 as usize));
            self.hwnd_to_window.remove(&(sess.banner_hwnd.0 as usize));
            unsafe {
                if let Some(hook) = sess.location_hook {
                    let _ = UnhookWinEvent(hook);
                }
                let _ = DestroyWindow(sess.glass_hwnd);
                let _ = DestroyWindow(sess.bar_hwnd);
                let _ = DestroyWindow(sess.banner_hwnd);
            }
        }
    }

    fn tick(&mut self) {
        // A command notification can also arrive during a desktop check.
        // Its command stays in the channel until the next tick.
        while let Ok(cmd) = self.cmd_rx.try_recv() {
            match cmd {
                OverlayCommand::Window(cmd) => self.handle_cmd(cmd),
                OverlayCommand::Float { chat, id, message } => {
                    let wants = self.floating.hear(
                        chat,
                        message,
                        &self.gfx,
                        &self.strings,
                        self.reduced_motion,
                    );
                    if let Some(id) = id {
                        emit_event(&self.stdout, &OverlayEvent::Float { id, wants });
                    }
                }
            }
        }
        self.floating.tick(&self.gfx, &self.strings);
        let now = Instant::now();
        let reconcile = now.duration_since(self.last_reconcile) >= Duration::from_millis(80);
        if reconcile {
            self.last_reconcile = now;
        }
        let mut closed: Vec<u64> = Vec::new();
        let strings = self.strings.clone();
        let reduced = self.reduced_motion;

        for (&wid, sess) in self.sessions.iter_mut() {
            if let Some(at) = sess.compact_at {
                if now >= at {
                    sess.compact_at = None;
                    sess.compact = true;
                    sess.dirty_bar = true;
                }
            }
            let Some(b) = query_bounds(sess.target_hwnd) else {
                closed.push(wid);
                continue;
            };
            if b.w <= 0 || b.h <= 0 || !on_desktop(&self.desktops, sess.target_hwnd) {
                sess.hide();
                continue;
            }
            sess.follow(b, now);

            if sess.reveal_at.is_some_and(|at| now < at) {
                continue;
            }
            if sess
                .cursor
                .tick(now, b.w as f32, b.h as f32, &strings.working, reduced)
            {
                sess.dirty_glass = true;
            }

            sess.paint(&self.gfx, &strings, b, now, reduced);
            // Render while hidden. Only reveal a whole, still attached stack.
            let mut shown = false;
            for panel in [sess.glass_hwnd, sess.bar_hwnd, sess.banner_hwnd] {
                if panel == sess.banner_hwnd && sess.handoff_msg.is_none() {
                    continue;
                }
                if unsafe { IsWindowVisible(panel).as_bool() } {
                    continue;
                }
                if unsafe { GetWindow(panel, GW_OWNER) }.ok() != Some(sess.target_hwnd)
                    || !on_desktop(&self.desktops, sess.target_hwnd)
                    || query_bounds(sess.target_hwnd) != Some(b)
                {
                    sess.hide();
                    break;
                }
                unsafe {
                    let _ = ShowWindow(panel, SW_SHOWNOACTIVATE);
                }
                shown = true;
            }
            if sess.bounds.is_none() {
                continue;
            }
            if reconcile || shown {
                let mut stack = Vec::with_capacity(3);
                if sess.handoff_msg.is_some() {
                    stack.push(sess.banner_hwnd);
                }
                stack.push(sess.bar_hwnd);
                stack.push(sess.glass_hwnd);
                place_above_target(sess.target_hwnd, &stack);
            }
            if sess.reveal_at.take().is_some() {
                if on_desktop(&self.desktops, sess.target_hwnd)
                    && query_bounds(sess.target_hwnd) == Some(b)
                {
                    sess.cloak(false);
                } else {
                    sess.hide();
                }
            }
        }

        for wid in closed {
            self.remove_session(wid);
            emit_event(&self.stdout, &OverlayEvent::WindowClosed { window_id: wid });
        }
    }
}

// The label is on the glass, underneath the controls. Keep it clear of the
// actual bar, including when a hover expands it over a stationary cursor.
// There is none where the window has no room for it, above the bar or beside it.
fn label_origin(
    (cx, cy): (f32, f32),
    (width, height): (f32, f32),
    window: WinRect,
    bar: WinRect,
    resting: bool,
) -> Option<(f32, f32)> {
    let w = window.w as f32;
    let h = window.h as f32;
    let left = resting || (cx + 14.0 + width + 8.0 > w && cx - 10.0 - width >= 4.0);
    let x = if left { cx - 10.0 - width } else { cx + 14.0 };
    let x = x.clamp(4.0, (w - width - 4.0).max(4.0));
    let (bx, bw) = ((bar.x - window.x) as f32, bar.w as f32);
    let bottom = if x + width > bx && x < bx + bw {
        (bar.y - window.y) as f32
    } else {
        h
    };
    let mut y = if resting { cy - 2.0 } else { cy + 20.0 };
    if y + height + 8.0 > bottom && cy - 14.0 - height >= 4.0 {
        y = cy - 14.0 - height;
    }
    if height + 8.0 <= bottom {
        return Some((x, y.clamp(4.0, bottom - height - 4.0)));
    }
    let (before, after) = (bx - width - 4.0, bx + bw + 4.0);
    let sides = if cx < bx + bw / 2.0 {
        [before, after]
    } else {
        [after, before]
    };
    let x = sides
        .into_iter()
        .find(|x| *x >= 4.0 && x + width + 4.0 <= w)?;
    (height + 8.0 <= h).then(|| (x, y.clamp(4.0, h - height - 4.0)))
}

#[test]
fn cursor_goes_when_the_user_takes_over_and_says_what_the_agent_does_after_a_click() {
    let message = |label: &str, at| CursorMessage {
        action: CursorAction::Click,
        label: label.into(),
        at,
        to: None,
        up: false,
        live: false,
        ms: 0.0,
    };
    let point = vixi_protocol::Point { x: 40.0, y: 40.0 };
    let later = Instant::now() + Duration::from_secs(2);
    let mut cursor = CursorAnim::new();
    cursor.show(message("Clicking Save", Some(point)), 800.0, 600.0, false);
    cursor.tick(later, 800.0, 600.0, "Working", false);
    assert_eq!(cursor.label, "Working");
    cursor.show(message("Reading", None), 800.0, 600.0, false);
    cursor.show(message("Clicking Save", Some(point)), 800.0, 600.0, false);
    assert_eq!(cursor.label, "Clicking Save");
    cursor.tick(later, 800.0, 600.0, "Working", false);
    assert_eq!(cursor.label, "Reading");
    cursor.hide(later, false);
    assert!(!cursor.shown);
    assert_eq!(cursor.current_opacity(later + Duration::from_secs(1)), 0.0);
}

#[test]
fn a_late_tick_paints_the_end_of_the_cursor_fade_once() {
    for reduced in [false, true] {
        let mut cursor = CursorAnim::new();
        cursor.shown = true;
        cursor.target_opacity = 1.0;
        let start = Instant::now() + Duration::from_secs(1);
        cursor.hide(start, reduced);
        let mid = start + Duration::from_millis(if reduced { 48 } else { 128 });
        assert!(cursor.tick(mid, 800., 600., "Working", reduced));
        assert!(cursor.current_opacity(mid) > 0.1);
        let late = start + Duration::from_millis(400);
        assert!(cursor.tick(late, 800., 600., "Working", reduced));
        assert_eq!(cursor.current_opacity(late), 0.0);
        assert!(!cursor.tick(
            late + Duration::from_millis(16),
            800.,
            600.,
            "Working",
            reduced
        ));
    }
}

#[test]
fn cursor_label_clears_the_bar_when_it_expands() {
    let window = WinRect {
        x: -1393,
        y: 393,
        w: 866,
        h: 539,
    };
    let bar = WinRect {
        x: -1136,
        y: 872,
        w: 352,
        h: 44,
    };
    let compact = WinRect {
        x: -982,
        w: 44,
        ..bar
    };
    let label = |bar| label_origin((159., 451.), (136., 22.), window, bar, false).unwrap();
    assert_eq!(label(compact), (173., 471.));
    assert_eq!(label(bar), (173., 415.));
    let (_, y) = label_origin((440., 510.), (136., 22.), window, bar, false).unwrap();
    assert!(y + 22. < (bar.y - window.y) as f32);
}

#[test]
fn cursor_label_goes_beside_the_bar_in_a_low_window() {
    let window = WinRect {
        x: 0,
        y: 0,
        w: 800,
        h: 80,
    };
    let bar = WinRect {
        x: 224,
        y: 20,
        w: 352,
        h: 44,
    };
    for cx in [10., 300., 399., 401., 560., 790.] {
        let (x, y) = label_origin((cx, 40.), (136., 22.), window, bar, false).unwrap();
        assert!(x + 136. <= 224. || x >= 576., "{x} {y}");
        assert!(
            x >= 4. && x + 140. <= 800. && y >= 4. && y + 26. <= 80.,
            "{x} {y}"
        );
    }
    // Nor is there room beside it.
    let window = WinRect { w: 420, ..window };
    let bar = WinRect { x: 34, ..bar };
    assert_eq!(
        label_origin((200., 40.), (136., 22.), window, bar, false),
        None
    );
}

fn render_glass(gfx: &Gfx, sess: &SessionOverlay, b: WinRect, now: Instant, reduced_motion: bool) {
    let w = b.w as f32;
    let h = b.h as f32;
    gfx.render_layered(sess.glass_hwnd, b.x, b.y, b.w, b.h, |g| {
        // 1. Red outline + soft inner glow matching Outline.swift
        let outline_alpha = match sess.state {
            OverlayState::Active => 1.0,
            OverlayState::Idle => 0.45,
            OverlayState::Takeover | OverlayState::Stopped => 0.0,
        };
        if outline_alpha > 0.0 {
            let radius = 10.0f32.min(w / 2.0).min(h / 2.0);
            if sess.state == OverlayState::Active {
                // Soft inner glow (layered translucent inset strokes)
                for (inset, alpha) in [(4.0f32, 0.22f32), (7.5, 0.12), (11.5, 0.05)] {
                    if w > inset * 2.0 && h > inset * 2.0 {
                        let rr = D2D1_ROUNDED_RECT {
                            rect: D2D_RECT_F {
                                left: inset,
                                top: inset,
                                right: w - inset,
                                bottom: h - inset,
                            },
                            radiusX: (radius - inset * 0.5).max(0.0),
                            radiusY: (radius - inset * 0.5).max(0.0),
                        };
                        if let Ok(br) = g.brush(with_alpha(BrandColors::STAR, alpha)) {
                            unsafe { g.rt.DrawRoundedRectangle(&rr, &br, 4.0, None) };
                        }
                    }
                }
            }
            let rr = D2D1_ROUNDED_RECT {
                rect: D2D_RECT_F {
                    left: 1.5,
                    top: 1.5,
                    right: w - 1.5,
                    bottom: h - 1.5,
                },
                radiusX: (radius - 1.5).max(0.0),
                radiusY: (radius - 1.5).max(0.0),
            };
            if let Ok(br) = g.brush(with_alpha(BrandColors::STAR, outline_alpha)) {
                unsafe { g.rt.DrawRoundedRectangle(&rr, &br, 3.0, None) };
            }
        }

        // 2. Cursor, halo, ripple, and label pill matching Cursor.swift
        let op = sess.cursor.current_opacity(now);
        if op <= 0.01 {
            return;
        }
        let (cx, cy) = sess.cursor.current_pos(now);

        // Hover / drag halo
        let dragging = !sess.cursor.resting && sess.cursor.action == CursorAction::Drag;
        let hovering = !sess.cursor.resting && sess.cursor.action == CursorAction::Hover;
        if dragging || hovering {
            let pulse = if hovering && !reduced_motion {
                0.45 + 0.45 * (0.5 + 0.5 * (now.elapsed().as_secs_f32() * 5.0).sin())
            } else {
                0.9
            };
            let color = if dragging {
                BrandColors::RIPPLE
            } else {
                BrandColors::TEAL
            };
            if dragging {
                g.fill_ellipse(cx, cy, 13.0, with_alpha(BrandColors::RIPPLE, 0.28 * op));
            }
            g.draw_ellipse_ring(cx, cy, 13.0, with_alpha(color, pulse * op), 2.0, false);
            g.draw_ellipse_ring(
                cx,
                cy,
                14.5,
                with_alpha(BrandColors::WHITE, 0.5 * pulse * op),
                1.0,
                false,
            );
        }

        // Click ripples
        let dashed = sess.cursor.action == CursorAction::Rightclick;
        for c_opt in [sess.cursor.click_at, sess.cursor.second_click_at] {
            if let Some(at) = c_opt {
                if now >= at && !reduced_motion {
                    let t = (now.duration_since(at).as_secs_f32() / 0.65).clamp(0.0, 1.0);
                    if t < 1.0 {
                        let e = ease_out_cubic(t);
                        let r = 14.0 * (0.35 + (1.7 - 0.35) * e);
                        let a = 0.95 * (1.0 - e) * op;
                        g.draw_ellipse_ring(
                            cx,
                            cy,
                            r,
                            with_alpha(BrandColors::RIPPLE, a),
                            2.0,
                            dashed,
                        );
                        g.draw_ellipse_ring(
                            cx,
                            cy,
                            r + 1.5,
                            with_alpha(BrandColors::WHITE, 0.6 * a),
                            1.0,
                            false,
                        );
                    }
                }
            }
        }

        // Gradient arrow
        let arrow_scale = if dragging { 0.9 } else { 1.0 };
        g.draw_arrow_cursor(cx, cy, arrow_scale, op);

        // Label pill
        if !sess.cursor.label.is_empty() {
            let side = 10.0f32;
            let gap = 5.0f32;
            let is_scroll = sess.cursor.action == CursorAction::Scroll;
            let is_typing = sess.cursor.action == CursorAction::Type;
            let chev_w = if is_scroll { 12.0 + gap } else { 0.0 };
            let dots_w = if is_typing { gap + 13.0 } else { 0.0 };
            let max_text = (280.0 - 2.0 * side - chev_w - dots_w).max(20.0);
            let (tw, _) = g.measure_text(&sess.cursor.label, &g.font_tag, max_text, false);
            let pill_w = (2.0 * side + chev_w + tw.min(max_text) + dots_w).max(24.0);
            let pill_h = 22.0f32;
            let Some((px, py)) = label_origin(
                (cx, cy),
                (pill_w, pill_h),
                b,
                sess.bar_rect,
                sess.cursor.resting,
            ) else {
                return;
            };

            let rr = D2D1_ROUNDED_RECT {
                rect: D2D_RECT_F {
                    left: px,
                    top: py,
                    right: px + pill_w,
                    bottom: py + pill_h,
                },
                radiusX: 11.0,
                radiusY: 11.0,
            };
            if let Ok(br) = g.brush(with_alpha(BrandColors::INDIGO, op)) {
                unsafe { g.rt.FillRoundedRectangle(&rr, &br) };
            }
            if let Ok(ring) = g.brush(with_alpha(BrandColors::WHITE, 0.30 * op)) {
                unsafe { g.rt.DrawRoundedRectangle(&rr, &ring, 1.0, None) };
            }
            if is_scroll {
                g.draw_chevron(px + side + 6.0, py + 11.0, sess.cursor.up, op);
            }
            g.draw_text(
                &sess.cursor.label,
                &g.font_tag,
                D2D_RECT_F {
                    left: px + side + chev_w,
                    top: py,
                    right: px + side + chev_w + tw.min(max_text) + 2.0,
                    bottom: py + pill_h,
                },
                with_alpha(BrandColors::WHITE, op),
                false,
                false,
            );
            if is_typing {
                let phase = (now.elapsed().as_secs_f32() * 6.0) as f32;
                for i in 0..3 {
                    let a = if reduced_motion {
                        0.8
                    } else {
                        0.35 + 0.65 * (0.5 + 0.5 * (phase + i as f32 * 0.9).sin())
                    };
                    let dx = px + side + chev_w + tw.min(max_text) + gap + 1.5 + (i as f32) * 5.0;
                    g.fill_ellipse(dx, py + 11.0, 1.5, with_alpha(BrandColors::WHITE, a * op));
                }
            }
        }
    });
}

// Like the Mac bar, drop the title and its extra gap if even a shortened title
// would have less than 60 points, and the logo when the buttons need its room.
// They keep their measured widths. Returns the bar's width, whether it has the
// logo, and the title's width.
fn bar_layout(window: i32, buttons: f32, title: f32) -> (i32, bool, Option<f32>) {
    let limit = (window as f32 * 0.92).clamp(44.0, 560.0);
    let controls = 16.0 + 20.0 + 12.0 + buttons + 8.0;
    if controls > limit {
        return ((8.0 + buttons + 8.0).min(limit).round() as i32, false, None);
    }
    let room = limit - controls - 12.0;
    if room < 60.0 {
        return (controls.round() as i32, true, None);
    }
    let width = title.min(room);
    ((controls + 12.0 + width).round() as i32, true, Some(width))
}

#[test]
fn narrow_bar_drops_the_title_and_then_the_logo() {
    assert_eq!(bar_layout(800, 148., 130.), (346, true, Some(130.)));
    assert_eq!(bar_layout(300, 148., 130.), (276, true, Some(60.)));
    assert_eq!(bar_layout(299, 148., 130.), (204, true, None));
    assert_eq!(bar_layout(222, 148., 130.), (204, true, None));
    assert_eq!(bar_layout(221, 148., 130.), (164, false, None));
    assert_eq!(bar_layout(160, 148., 130.), (147, false, None));
}

fn render_bar(gfx: &Gfx, sess: &mut SessionOverlay, b: WinRect, strings: &OverlayStrings) {
    let expanded = !sess.compact || sess.bar_hovered;
    let bar_h = 44i32;
    let mut buttons: Vec<HitButton> = Vec::new();
    let title: &str;
    let bar_w: i32;
    let has_logo;
    let title_width;

    if !expanded {
        title = "";
        bar_w = 44;
        has_logo = true;
        title_width = None;
    } else {
        let specs: Vec<(&str, &'static str, bool)> = match sess.state {
            OverlayState::Active | OverlayState::Idle => {
                title = &strings.using;
                vec![
                    (&strings.takeover, "takeover", false),
                    (&strings.stop, "stop", true),
                ]
            }
            OverlayState::Takeover => {
                title = &strings.control;
                vec![(&strings.handback, "handback", false)]
            }
            OverlayState::Stopped => {
                title = &strings.stopped;
                vec![
                    (&strings.resume, "handback", false),
                    (&strings.dismiss, "dismiss", false),
                ]
            }
        };
        let (title_w, _) = gfx.measure_text(title, &gfx.font_semibold, 240.0, false);
        let mut btn_total = 0.0f32;
        let mut measured_btns = Vec::new();
        for (lbl, act, danger) in specs {
            let (bw, _) = gfx.measure_text(lbl, &gfx.font_medium, 160.0, false);
            let w = (bw + 24.0).max(48.0);
            measured_btns.push((lbl.to_string(), act, danger, w));
            btn_total += w;
        }
        btn_total += ((measured_btns.len().saturating_sub(1)) as f32) * 6.0;
        (bar_w, has_logo, title_width) = bar_layout(b.w, btn_total, title_w);

        // Place buttons from the right edge inward
        let mut cur_right = (bar_w as f32) - 8.0;
        for (lbl, act, danger, w) in measured_btns.into_iter().rev() {
            let rect = D2D_RECT_F {
                left: cur_right - w,
                top: 8.0,
                right: cur_right,
                bottom: 36.0,
            };
            buttons.push(HitButton {
                action: act,
                rect,
                label: lbl,
                danger,
            });
            cur_right -= w + 6.0;
        }
        buttons.reverse();
    }

    let bx = b.x + (b.w - bar_w) / 2;
    let by = b.y + b.h - bar_h - 16;
    sess.bar_buttons = buttons;
    sess.bar_rect = WinRect {
        x: bx,
        y: by,
        w: bar_w,
        h: bar_h,
    };

    let hovered_btn = sess.hovered_btn;
    let btns_snapshot = sess.bar_buttons.clone();
    let rtl = strings.rtl;

    gfx.render_layered(sess.bar_hwnd, bx, by, bar_w, bar_h, |g| {
        let rr = D2D1_ROUNDED_RECT {
            rect: D2D_RECT_F {
                left: 0.5,
                top: 0.5,
                right: (bar_w as f32) - 0.5,
                bottom: (bar_h as f32) - 0.5,
            },
            radiusX: 22.0,
            radiusY: 22.0,
        };
        if let Ok(bg) = g.brush(BrandColors::STAGE) {
            unsafe { g.rt.FillRoundedRectangle(&rr, &bg) };
        }
        if let Ok(edge) = g.brush(BrandColors::HAIRLINE) {
            unsafe { g.rt.DrawRoundedRectangle(&rr, &edge, 1.0, None) };
        }
        if !expanded {
            g.draw_vixi_logo(12.0, 12.0, 20.0);
            return;
        }
        if has_logo {
            g.draw_vixi_logo(16.0, 12.0, 20.0);
        }
        if let Some(width) = title_width {
            g.draw_text(
                title,
                &g.font_semibold,
                D2D_RECT_F {
                    left: 48.0,
                    top: 0.0,
                    right: 48.0 + width,
                    bottom: bar_h as f32,
                },
                BrandColors::TEXT,
                rtl,
                false,
            );
        }
        for (idx, bt) in btns_snapshot.iter().enumerate() {
            let is_hov = hovered_btn == Some(idx);
            let fill = if bt.danger {
                if is_hov {
                    BrandColors::DANGER_HOVER
                } else {
                    BrandColors::DANGER_SOFT
                }
            } else if is_hov {
                BrandColors::BUTTON_HOVER
            } else {
                BrandColors::BUTTON
            };
            let text_col = if bt.danger {
                BrandColors::DANGER
            } else {
                BrandColors::TEXT
            };
            let brr = D2D1_ROUNDED_RECT {
                rect: bt.rect,
                radiusX: 14.0,
                radiusY: 14.0,
            };
            if let Ok(br) = g.brush(fill) {
                unsafe { g.rt.FillRoundedRectangle(&brr, &br) };
            }
            let (lw, _) = g.measure_text(
                &bt.label,
                &g.font_medium,
                bt.rect.right - bt.rect.left,
                false,
            );
            let tx = bt.rect.left + ((bt.rect.right - bt.rect.left) - lw).max(0.0) / 2.0;
            g.draw_text(
                &bt.label,
                &g.font_medium,
                D2D_RECT_F {
                    left: tx,
                    top: bt.rect.top,
                    right: bt.rect.right,
                    bottom: bt.rect.bottom,
                },
                text_col,
                rtl,
                false,
            );
        }
    });
}

fn render_banner(gfx: &Gfx, sess: &mut SessionOverlay, b: WinRect, strings: &OverlayStrings) {
    let Some(ref msg) = sess.handoff_msg else {
        return;
    };
    let (app_w, _) = gfx.measure_text(&sess.app, &gfx.font_bold, 140.0, false);
    let (msg_w, msg_h) = gfx.measure_text(msg, &gfx.font_semibold, 300.0, true);
    let (btn_tw, _) = gfx.measure_text(&strings.cont, &gfx.font_medium, 120.0, false);
    let btn_w = (btn_tw + 24.0).max(72.0);
    let desired_w = (16.0 + 20.0 + 10.0 + app_w + 10.0 + msg_w + 12.0 + btn_w + 10.0).ceil();
    let bw = desired_w
        .min(((b.w as f32) * 0.92).min(560.0))
        .max(200.0)
        .round() as i32;
    let bh = (msg_h + 20.0).clamp(44.0, 120.0).round() as i32;
    let bx = b.x + (b.w - bw) / 2;
    let by = b.y + 16;

    let btn_rect = D2D_RECT_F {
        left: (bw as f32) - 8.0 - btn_w,
        top: ((bh as f32) - 28.0) / 2.0,
        right: (bw as f32) - 8.0,
        bottom: ((bh as f32) + 28.0) / 2.0,
    };
    sess.banner_btn_rect = Some(btn_rect);
    sess.banner_rect = WinRect {
        x: bx,
        y: by,
        w: bw,
        h: bh,
    };

    let app_str = sess.app.clone();
    let msg_str = msg.clone();
    let cont_str = strings.cont.clone();
    let hovered = sess.banner_hovered_btn;
    let rtl = strings.rtl;

    gfx.render_layered(sess.banner_hwnd, bx, by, bw, bh, |g| {
        let rr = D2D1_ROUNDED_RECT {
            rect: D2D_RECT_F {
                left: 0.5,
                top: 0.5,
                right: (bw as f32) - 0.5,
                bottom: (bh as f32) - 0.5,
            },
            radiusX: 22.0,
            radiusY: 22.0,
        };
        if let Ok(bg) = g.brush(BrandColors::STAGE) {
            unsafe { g.rt.FillRoundedRectangle(&rr, &bg) };
        }
        if let Ok(edge) = g.brush(BrandColors::HAIRLINE) {
            unsafe { g.rt.DrawRoundedRectangle(&rr, &edge, 1.0, None) };
        }
        g.draw_vixi_logo(14.0, ((bh as f32) - 20.0) / 2.0, 20.0);
        g.draw_text(
            &app_str,
            &g.font_bold,
            D2D_RECT_F {
                left: 42.0,
                top: 0.0,
                right: 42.0 + app_w + 4.0,
                bottom: bh as f32,
            },
            BrandColors::TEXT,
            rtl,
            false,
        );
        g.draw_text(
            &msg_str,
            &g.font_semibold,
            D2D_RECT_F {
                left: 42.0 + app_w + 10.0,
                top: 4.0,
                right: btn_rect.left - 10.0,
                bottom: (bh as f32) - 4.0,
            },
            BrandColors::TEXT,
            rtl,
            true,
        );
        let brr = D2D1_ROUNDED_RECT {
            rect: btn_rect,
            radiusX: 14.0,
            radiusY: 14.0,
        };
        if let Ok(br) = g.brush(if hovered {
            BrandColors::DANGER
        } else {
            BrandColors::STAR
        }) {
            unsafe { g.rt.FillRoundedRectangle(&brr, &br) };
        }
        let tx = btn_rect.left + ((btn_rect.right - btn_rect.left) - btn_tw).max(0.0) / 2.0;
        g.draw_text(
            &cont_str,
            &g.font_medium,
            D2D_RECT_F {
                left: tx,
                top: btn_rect.top,
                right: btn_rect.right,
                bottom: btn_rect.bottom,
            },
            BrandColors::WHITE,
            rtl,
            false,
        );
    });
}

fn pt_in_rect(x: f32, y: f32, r: D2D_RECT_F) -> bool {
    x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_MOUSEACTIVATE {
        return LRESULT(MA_NOACTIVATE as isize);
    }
    if msg == WM_VIXI_EOF {
        PostQuitMessage(0);
        return LRESULT(0);
    }
    if !matches!(
        msg,
        WM_VIXI_CMD
            | WM_TIMER
            | WM_MOUSEMOVE
            | WM_MOUSELEAVE
            | WM_LBUTTONDOWN
            | WM_LBUTTONUP
            | WM_RBUTTONUP
            | WM_SETTINGCHANGE
            | WM_DPICHANGED
            | WM_DISPLAYCHANGE
    ) {
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    if msg == WM_RBUTTONUP {
        // TrackPopupMenu runs a nested message loop. Do not borrow AppState across it.
        let Some((strings, shown)) = with_app(|app| {
            (app.interactive && app.floating.owns(hwnd))
                .then(|| (app.strings.clone(), app.floating.displayed()))
        })
        .flatten() else {
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        };
        if let Some(action) = floating::menu(hwnd, &strings) {
            with_app(|app| {
                if app.floating.displayed() == shown && app.interactive {
                    if let Some(event) = app.floating.action(action) {
                        emit_click(&app.stdout, &event);
                    }
                }
            });
        }
        return LRESULT(0);
    }
    with_app(|app| handle_message(app, hwnd, msg, wparam, lparam))
        .unwrap_or_else(|| DefWindowProcW(hwnd, msg, wparam, lparam))
}

unsafe fn handle_message(
    app: &mut AppState,
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if app.floating.owns(hwnd)
        && !app.interactive
        && matches!(msg, WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONUP)
    {
        return LRESULT(0);
    }
    if msg == WM_SETTINGCHANGE {
        app.reduced_motion = is_reduced_motion();
    }
    if app.floating.owns(hwnd) && msg != WM_TIMER {
        if let Some(event) = app
            .floating
            .input(msg, lparam, &app.strings, app.reduced_motion)
        {
            emit_click(&app.stdout, &event);
        }
        return LRESULT(0);
    }
    if msg == WM_VIXI_CMD || (msg == WM_TIMER && wparam.0 == TIMER_TICK) {
        app.tick();
        return LRESULT(0);
    }
    match msg {
        WM_MOUSEMOVE => {
            let x = (lparam.0 & 0xFFFF) as i16 as f32;
            let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as f32;
            let mut tme = TRACKMOUSEEVENT {
                cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                dwFlags: TME_LEAVE,
                hwndTrack: hwnd,
                dwHoverTime: 0,
            };
            let _ = TrackMouseEvent(&mut tme);
            if let Some(&(wid, kind)) = app.hwnd_to_window.get(&(hwnd.0 as usize)) {
                if let Some(sess) = app.sessions.get_mut(&wid) {
                    match kind {
                        SurfaceKind::Bar => {
                            let prev_hov = sess.bar_hovered;
                            let prev_btn = sess.hovered_btn;
                            sess.bar_hovered = true;
                            sess.hovered_btn = sess
                                .bar_buttons
                                .iter()
                                .position(|b| pt_in_rect(x, y, b.rect));
                            if !prev_hov || prev_btn != sess.hovered_btn {
                                sess.dirty_bar = true;
                            }
                        }
                        SurfaceKind::Banner => {
                            let now_hov = sess
                                .banner_btn_rect
                                .map(|r| pt_in_rect(x, y, r))
                                .unwrap_or(false);
                            if now_hov != sess.banner_hovered_btn {
                                sess.banner_hovered_btn = now_hov;
                                sess.dirty_banner = true;
                            }
                        }
                    }
                }
            }
            return LRESULT(0);
        }
        WM_MOUSELEAVE => {
            if let Some(&(wid, kind)) = app.hwnd_to_window.get(&(hwnd.0 as usize)) {
                if let Some(sess) = app.sessions.get_mut(&wid) {
                    match kind {
                        SurfaceKind::Bar => {
                            if sess.bar_hovered || sess.hovered_btn.is_some() {
                                sess.bar_hovered = false;
                                sess.hovered_btn = None;
                                sess.dirty_bar = true;
                            }
                        }
                        SurfaceKind::Banner => {
                            if sess.banner_hovered_btn {
                                sess.banner_hovered_btn = false;
                                sess.dirty_banner = true;
                            }
                        }
                    }
                }
            }
            return LRESULT(0);
        }
        WM_LBUTTONUP => {
            let x = (lparam.0 & 0xFFFF) as i16 as f32;
            let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as f32;
            if let Some(&(wid, kind)) = app.hwnd_to_window.get(&(hwnd.0 as usize)) {
                if let Some(sess) = app.sessions.get(&wid) {
                    match kind {
                        SurfaceKind::Bar => {
                            if let Some(bt) =
                                sess.bar_buttons.iter().find(|b| pt_in_rect(x, y, b.rect))
                            {
                                emit_click(
                                    &app.stdout,
                                    &OverlayEvent::Button {
                                        window_id: wid,
                                        action: bt.action,
                                    },
                                );
                            }
                        }
                        SurfaceKind::Banner => {
                            if sess
                                .banner_btn_rect
                                .map(|r| pt_in_rect(x, y, r))
                                .unwrap_or(false)
                            {
                                emit_click(
                                    &app.stdout,
                                    &OverlayEvent::Button {
                                        window_id: wid,
                                        action: "handoff_continue",
                                    },
                                );
                            }
                        }
                    }
                }
            }
            return LRESULT(0);
        }
        _ => {}
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

fn main() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }

    let hinst = unsafe { GetModuleHandleW(None) }.unwrap_or_default();
    for class_name in [
        w!("VixiOverlayGlass"),
        w!("VixiOverlayBar"),
        w!("VixiOverlayHost"),
        w!("VixiPreview"),
    ] {
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinst.into(),
            lpszClassName: class_name,
            ..Default::default()
        };
        unsafe { RegisterClassW(&wc) };
    }

    let host = create_layered_window(w!("VixiOverlayHost"), true, HWND::default());
    let gfx = match Gfx::new() {
        Ok(g) => g,
        Err(_) => return,
    };

    let (cmd_tx, cmd_rx) = mpsc::channel::<OverlayCommand>();
    let host_raw = host.0 as usize;
    thread::Builder::new()
        .name("vixi-overlay-stdin".into())
        .spawn(move || {
            let stdin = io::stdin();
            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(cmd) = serde_json::from_str::<OverlayCommand>(&line) {
                    if cmd_tx.send(cmd).is_ok() {
                        unsafe {
                            let _ = PostMessageW(
                                HWND(host_raw as *mut _),
                                WM_VIXI_CMD,
                                WPARAM(0),
                                LPARAM(0),
                            );
                        }
                    }
                }
            }
            unsafe {
                let _ = PostMessageW(HWND(host_raw as *mut _), WM_VIXI_EOF, WPARAM(0), LPARAM(0));
            }
        })
        .expect("spawn stdin reader");

    let state = AppState {
        floating: floating::Floating::default(),
        desktops: unsafe { CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_ALL) }.ok(),
        gfx,
        strings: OverlayStrings::default(),
        interactive: true,
        sessions: HashMap::new(),
        hwnd_to_window: HashMap::new(),
        stdout: Arc::new(Mutex::new(io::stdout())),
        cmd_rx,
        reduced_motion: is_reduced_motion(),
        last_reconcile: Instant::now(),
    };
    APP.with(|ui| ui.state.replace(Some(state)));
    unsafe {
        SetTimer(host, TIMER_TICK, 16, None);
    }

    let hooks = [
        EVENT_OBJECT_HIDE,
        EVENT_OBJECT_CLOAKED,
        EVENT_SYSTEM_MINIMIZESTART,
    ]
    .map(|event| watch(event, 0, 0));
    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, HWND::default(), 0, 0) }.as_bool() {
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    // Detach before unhooking or destroying windows, which can also call us back.
    let mut state = APP.with(|ui| ui.state.take()).unwrap();
    unsafe {
        for hook in hooks {
            let _ = UnhookWinEvent(hook);
        }
        let _ = KillTimer(host, TIMER_TICK);
        let ids: Vec<u64> = state.sessions.keys().copied().collect();
        for id in ids {
            state.remove_session(id);
        }
        let _ = DestroyWindow(host);
    }
}
