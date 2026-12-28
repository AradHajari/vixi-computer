use std::mem::size_of;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread;
use std::time::{Duration, Instant};

use vixi_protocol::{ClickArg, DrawArg, KeyPressArg, NativeClickArg, NativeKeysArg};
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    IsWindowEnabled, SendInput, VkKeyScanW, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE,
    KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_MOVE_NOCOALESCE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT,
    MOUSE_EVENT_FLAGS, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE,
    VK_F1, VK_F10, VK_F11, VK_F12, VK_F2, VK_F3, VK_F4, VK_F5, VK_F6, VK_F7, VK_F8, VK_F9, VK_HOME,
    VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB,
    VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindowRect, IsIconic,
    IsWindowVisible, PostMessageW, SetCursorPos, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE,
};

use crate::guard::{DesktopGuard, VIXI_EXTRA_INFO};
use crate::win32::{hwnd_from_u64, is_cloaked, is_valid_window, pid_matches_window, window_bounds};

const MAX_POINTS: usize = 100_000;
const DEFAULT_SPEED_PX_PER_SEC: f64 = 1200.0;
const FRAME_REST: Duration = Duration::from_millis(16);

#[derive(Debug)]
pub struct InputError {
    pub code: &'static str,
    pub message: String,
}

impl InputError {
    pub fn new(code: &'static str, msg: impl Into<String>) -> Self {
        Self {
            code,
            message: msg.into(),
        }
    }
}

fn screen_to_abs(px: i32, py: i32) -> (i32, i32) {
    let vx = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let vy = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let vw = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(1);
    let vh = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(1);
    let nx = (((px - vx) as f64) * 65535.0 / ((vw - 1).max(1) as f64)).round() as i32;
    let ny = (((py - vy) as f64) * 65535.0 / ((vh - 1).max(1) as f64)).round() as i32;
    (nx.clamp(0, 65535), ny.clamp(0, 65535))
}

fn send_mouse(
    guard: &DesktopGuard,
    px: i32,
    py: i32,
    flags: MOUSE_EVENT_FLAGS,
) -> Result<(), InputError> {
    guard.note_vixi_input();
    let (dx, dy) = screen_to_abs(px, py);
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: 0,
                dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: VIXI_EXTRA_INFO,
            },
        },
    };
    let sent = unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
    if sent != 1 {
        return Err(InputError::new(
            "failed",
            "Windows rejected mouse input (target may be elevated or blocked by UIPI)",
        ));
    }
    Ok(())
}

struct ButtonGuard<'a> {
    guard: &'a DesktopGuard,
    down: bool,
    right: bool,
    last_x: i32,
    last_y: i32,
}

impl<'a> Drop for ButtonGuard<'a> {
    fn drop(&mut self) {
        if self.down {
            let up = if self.right {
                MOUSEEVENTF_RIGHTUP
            } else {
                MOUSEEVENTF_LEFTUP
            };
            let _ = send_mouse(self.guard, self.last_x, self.last_y, up);
            self.down = false;
        }
    }
}

struct ModifierGuard<'a> {
    guard: &'a DesktopGuard,
    held: Vec<VIRTUAL_KEY>,
}

impl<'a> ModifierGuard<'a> {
    fn press(guard: &'a DesktopGuard, names: &[String]) -> Result<Self, InputError> {
        let mut held = Vec::with_capacity(names.len());
        for name in names {
            let vk = modifier_vk(name).ok_or_else(|| {
                InputError::new("invalid", format!("unknown modifier \"{name}\""))
            })?;
            send_vk(guard, vk, false)?;
            held.push(vk);
        }
        Ok(Self { guard, held })
    }
}

impl<'a> Drop for ModifierGuard<'a> {
    fn drop(&mut self) {
        for vk in self.held.iter().rev() {
            let _ = send_vk(self.guard, *vk, true);
        }
    }
}

fn modifier_vk(name: &str) -> Option<VIRTUAL_KEY> {
    match name.to_lowercase().as_str() {
        "ctrl" | "control" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" | "option" | "opt" => Some(VK_MENU),
        "win" | "meta" | "super" | "cmd" | "command" => Some(VK_LWIN),
        _ => None,
    }
}

fn named_vk(key: &str) -> Option<VIRTUAL_KEY> {
    match key.to_lowercase().replace('_', "").as_str() {
        "return" | "enter" | "\n" => Some(VK_RETURN),
        "tab" | "\t" => Some(VK_TAB),
        "space" => Some(VK_SPACE),
        "escape" | "esc" => Some(VK_ESCAPE),
        "backspace" | "delete" => Some(VK_BACK),
        "forwarddelete" | "del" => Some(VK_DELETE),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "pageup" => Some(VK_PRIOR),
        "pagedown" => Some(VK_NEXT),
        "up" | "arrowup" => Some(VK_UP),
        "down" | "arrowdown" => Some(VK_DOWN),
        "left" | "arrowleft" => Some(VK_LEFT),
        "right" | "arrowright" => Some(VK_RIGHT),
        "f1" => Some(VK_F1),
        "f2" => Some(VK_F2),
        "f3" => Some(VK_F3),
        "f4" => Some(VK_F4),
        "f5" => Some(VK_F5),
        "f6" => Some(VK_F6),
        "f7" => Some(VK_F7),
        "f8" => Some(VK_F8),
        "f9" => Some(VK_F9),
        "f10" => Some(VK_F10),
        "f11" => Some(VK_F11),
        "f12" => Some(VK_F12),
        _ => None,
    }
}

fn send_vk(guard: &DesktopGuard, vk: VIRTUAL_KEY, key_up: bool) -> Result<(), InputError> {
    guard.note_vixi_input();
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if key_up {
                    KEYEVENTF_KEYUP
                } else {
                    KEYBD_EVENT_FLAGS(0)
                },
                time: 0,
                dwExtraInfo: VIXI_EXTRA_INFO,
            },
        },
    };
    let sent = unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
    if sent != 1 {
        return Err(InputError::new("failed", "Windows rejected keyboard input"));
    }
    Ok(())
}

fn send_unicode_char(guard: &DesktopGuard, ch: char) -> Result<(), InputError> {
    guard.note_vixi_input();
    let mut buf = [0u16; 2];
    let units = ch.encode_utf16(&mut buf);
    for &u in units.iter() {
        let down = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: u,
                    dwFlags: KEYEVENTF_UNICODE,
                    time: 0,
                    dwExtraInfo: VIXI_EXTRA_INFO,
                },
            },
        };
        let up = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: u,
                    dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: VIXI_EXTRA_INFO,
                },
            },
        };
        let sent = unsafe { SendInput(&[down, up], size_of::<INPUT>() as i32) };
        if sent != 2 {
            return Err(InputError::new(
                "failed",
                "Windows rejected unicode keyboard input",
            ));
        }
    }
    Ok(())
}

fn verify_target(
    window_id: u64,
    expected_pid: Option<u32>,
) -> Result<(windows::Win32::Foundation::HWND, crate::win32::WinRect), InputError> {
    let hwnd = hwnd_from_u64(window_id);
    if !is_valid_window(hwnd)
        || !unsafe { IsWindowVisible(hwnd).as_bool() }
        || unsafe { IsIconic(hwnd).as_bool() }
        || is_cloaked(hwnd)
    {
        return Err(InputError::new(
            "not_found",
            "the window is gone or minimized",
        ));
    }
    if let Some(pid) = expected_pid {
        if !pid_matches_window(hwnd, pid) {
            return Err(InputError::new("not_found", "window owner changed"));
        }
    }
    let bounds = window_bounds(hwnd)
        .ok_or_else(|| InputError::new("not_found", "could not read window bounds"))?;
    Ok((hwnd, bounds))
}

fn foreground_still_target(
    hwnd: windows::Win32::Foundation::HWND,
    expected_pid: Option<u32>,
) -> bool {
    let fg = unsafe { GetForegroundWindow() };
    if fg == hwnd {
        return true;
    }
    if let Some(pid) = expected_pid {
        return pid_matches_window(fg, pid);
    }
    false
}

/// Smooth pen strokes over a target window.
/// When `arg.background` is false (default safe foreground mode), uses SendInput with continuous
/// foreground verification and RAII mouse-up release; when `arg.background` is true, posts
/// client-coordinate WM_LBUTTONDOWN/WM_MOUSEMOVE/WM_LBUTTONUP directly to the HWND.
pub fn execute_draw<F>(
    guard: &DesktopGuard,
    arg: &DrawArg,
    cancel: &Arc<AtomicBool>,
    mut on_move: F,
) -> Result<(), InputError>
where
    F: FnMut([f64; 2]),
{
    if arg.strokes.is_empty() {
        return Err(InputError::new(
            "invalid",
            "a stroke needs at least two points",
        ));
    }
    let mut parsed: Vec<Vec<[f64; 2]>> = Vec::with_capacity(arg.strokes.len());
    let mut total_pts = 0usize;
    for flat in &arg.strokes {
        if flat.len() < 4 || flat.len() % 2 != 0 {
            return Err(InputError::new(
                "invalid",
                "a stroke needs pairs of coordinates",
            ));
        }
        let mut pts = Vec::with_capacity(flat.len() / 2);
        for chunk in flat.chunks_exact(2) {
            if !chunk[0].is_finite() || !chunk[1].is_finite() {
                return Err(InputError::new(
                    "invalid",
                    "stroke coordinates must be finite",
                ));
            }
            pts.push([chunk[0], chunk[1]]);
        }
        total_pts += pts.len();
        parsed.push(pts);
    }
    if total_pts > MAX_POINTS {
        return Err(InputError::new("invalid", "too many stroke points"));
    }
    let duration_override = arg.ms.map(|m| m.clamp(0.0, 10_000.0) / 1000.0);

    for stroke in &parsed {
        if cancel.load(Ordering::Relaxed) {
            return Err(InputError::new("stopped", "stopped"));
        }
        let (hwnd, bounds) = verify_target(arg.window_id, arg.pid)?;
        for &[x, y] in stroke {
            if x < 0.0 || y < 0.0 || x > bounds.width as f64 || y > bounds.height as f64 {
                return Err(InputError::new(
                    "invalid",
                    "a point lies outside the window",
                ));
            }
        }
        if arg.background {
            draw_stroke_bg(
                hwnd,
                bounds,
                stroke,
                duration_override,
                cancel,
                &mut on_move,
            )?;
        } else {
            draw_stroke_fg(
                guard,
                hwnd,
                arg.pid,
                bounds,
                stroke,
                duration_override,
                cancel,
                &mut on_move,
            )?;
        }
    }
    Ok(())
}

/// Conditional cursor restoration RAII guard for explicitly opted-in foreground input.
/// Restores cursor position ONLY if Vixi still owns the cursor (never overwrites user movement).
struct CursorRestoreGuard {
    orig: Option<POINT>,
    last_sent: Option<POINT>,
}

impl CursorRestoreGuard {
    fn capture() -> Self {
        let mut pt = POINT::default();
        let orig = if unsafe { GetCursorPos(&mut pt).is_ok() } {
            Some(pt)
        } else {
            None
        };
        Self {
            orig,
            last_sent: None,
        }
    }

    fn note_sent(&mut self, x: i32, y: i32) {
        self.last_sent = Some(POINT { x, y });
    }
}

impl Drop for CursorRestoreGuard {
    fn drop(&mut self) {
        let Some(orig) = self.orig else { return };
        if let Some(expected) = self.last_sent {
            let mut cur = POINT::default();
            if unsafe { GetCursorPos(&mut cur).is_ok() } {
                // Only restore if the user didn't move the cursor away during the operation.
                if (cur.x - expected.x).abs() <= 4 && (cur.y - expected.y).abs() <= 4 {
                    let _ = unsafe { SetCursorPos(orig.x, orig.y) };
                }
            }
        }
    }
}

struct ChildHitCtx {
    sx: i32,
    sy: i32,
    best: HWND,
    best_area: i64,
}

unsafe extern "system" fn enum_child_hit(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut ChildHitCtx);
    if !IsWindowVisible(hwnd).as_bool() || !IsWindowEnabled(hwnd).as_bool() {
        return BOOL(1);
    }
    let mut r = RECT::default();
    if GetWindowRect(hwnd, &mut r).is_ok()
        && ctx.sx >= r.left
        && ctx.sx < r.right
        && ctx.sy >= r.top
        && ctx.sy < r.bottom
    {
        let area = (r.right - r.left) as i64 * (r.bottom - r.top) as i64;
        if area > 0 && area <= ctx.best_area {
            ctx.best_area = area;
            ctx.best = hwnd;
        }
    }
    BOOL(1)
}

/// Resolve the deepest visible, enabled child HWND containing screen point `(sx, sy)` (falls back to `root`).
fn deepest_child_at(root: HWND, sx: i32, sy: i32) -> HWND {
    let mut ctx = ChildHitCtx {
        sx,
        sy,
        best: root,
        best_area: i64::MAX,
    };
    unsafe {
        let _ = EnumChildWindows(
            root,
            Some(enum_child_hit),
            LPARAM(&mut ctx as *mut ChildHitCtx as isize),
        );
    }
    ctx.best
}

fn draw_stroke_fg<F>(
    guard: &DesktopGuard,
    hwnd: windows::Win32::Foundation::HWND,
    expected_pid: Option<u32>,
    bounds: crate::win32::WinRect,
    stroke: &[[f64; 2]],
    duration_override: Option<f64>,
    cancel: &Arc<AtomicBool>,
    on_move: &mut F,
) -> Result<(), InputError>
where
    F: FnMut([f64; 2]),
{
    if !foreground_still_target(hwnd, expected_pid) {
        return Err(InputError::new(
            "user_active",
            "target window is not in front",
        ));
    }
    let mut cursor_restore = CursorRestoreGuard::capture();
    let first = stroke[0];
    let sx = bounds.x + first[0].round() as i32;
    let sy = bounds.y + first[1].round() as i32;

    send_mouse(
        guard,
        sx,
        sy,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE,
    )?;
    cursor_restore.note_sent(sx, sy);
    thread::sleep(FRAME_REST);
    send_mouse(guard, sx, sy, MOUSEEVENTF_LEFTDOWN)?;
    let mut btn = ButtonGuard {
        guard,
        down: true,
        right: false,
        last_x: sx,
        last_y: sy,
    };
    thread::sleep(FRAME_REST);
    on_move(first);

    let length: f64 = stroke
        .windows(2)
        .map(|w| (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1]))
        .sum();
    let total_secs =
        duration_override.unwrap_or_else(|| (length / DEFAULT_SPEED_PX_PER_SEC).max(0.03));
    let pace = total_secs / ((stroke.len() - 1).max(1) as f64);
    let start = Instant::now();
    let mut last_emit = Instant::now();

    for (i, &pt) in stroke.iter().enumerate().skip(1) {
        if cancel.load(Ordering::Relaxed) {
            return Err(InputError::new("stopped", "stopped"));
        }
        if !foreground_still_target(hwnd, expected_pid) {
            return Err(InputError::new(
                "user_active",
                "focus moved away during stroke",
            ));
        }
        let px = bounds.x + pt[0].round() as i32;
        let py = bounds.y + pt[1].round() as i32;
        send_mouse(
            guard,
            px,
            py,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE,
        )?;
        cursor_restore.note_sent(px, py);
        btn.last_x = px;
        btn.last_y = py;
        if last_emit.elapsed() >= Duration::from_millis(16) || i + 1 == stroke.len() {
            on_move(pt);
            last_emit = Instant::now();
        }
        let target_time = Duration::from_secs_f64(pace * (i as f64));
        while !cancel.load(Ordering::Relaxed) {
            let elapsed = start.elapsed();
            if elapsed >= target_time {
                break;
            }
            let wait = (target_time - elapsed).min(Duration::from_millis(10));
            thread::sleep(wait);
        }
    }
    thread::sleep(FRAME_REST);
    drop(btn);
    thread::sleep(FRAME_REST);
    Ok(())
}

fn make_lparam(x: i32, y: i32) -> LPARAM {
    LPARAM((((y as u32 & 0xFFFF) << 16) | (x as u32 & 0xFFFF)) as isize)
}

fn post_checked(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> Result<(), InputError> {
    unsafe {
        PostMessageW(hwnd, msg, w, l)
            .map_err(|_| InputError::new("failed", "Windows rejected posted mouse message"))
    }
}

fn draw_stroke_bg<F>(
    hwnd: windows::Win32::Foundation::HWND,
    bounds: crate::win32::WinRect,
    stroke: &[[f64; 2]],
    duration_override: Option<f64>,
    cancel: &Arc<AtomicBool>,
    on_move: &mut F,
) -> Result<(), InputError>
where
    F: FnMut([f64; 2]),
{
    let start_sx = bounds.x + stroke[0][0].round() as i32;
    let start_sy = bounds.y + stroke[0][1].round() as i32;
    let target = deepest_child_at(hwnd, start_sx, start_sy);
    let to_client = |pt: [f64; 2]| {
        let mut p = POINT {
            x: bounds.x + pt[0].round() as i32,
            y: bounds.y + pt[1].round() as i32,
        };
        let _ = unsafe { ScreenToClient(target, &mut p) };
        p
    };
    let p0 = to_client(stroke[0]);
    // Send 3 hover moves (for toolkits that require cursor-enter before press) without touching cursor/focus.
    for delta in [-4, -2, 0] {
        post_checked(
            target,
            WM_MOUSEMOVE,
            WPARAM(0),
            make_lparam(p0.x + delta, p0.y + delta),
        )?;
        thread::sleep(FRAME_REST);
    }
    post_checked(
        target,
        WM_LBUTTONDOWN,
        WPARAM(0x0001 /* MK_LBUTTON */),
        make_lparam(p0.x, p0.y),
    )?;
    thread::sleep(FRAME_REST);
    on_move(stroke[0]);

    let length: f64 = stroke
        .windows(2)
        .map(|w| (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1]))
        .sum();
    let total_secs =
        duration_override.unwrap_or_else(|| (length / DEFAULT_SPEED_PX_PER_SEC).max(0.03));
    let pace = total_secs / ((stroke.len() - 1).max(1) as f64);
    let start = Instant::now();
    let mut last_p = p0;

    for (i, &pt) in stroke.iter().enumerate().skip(1) {
        if cancel.load(Ordering::Relaxed) {
            let _ = unsafe {
                PostMessageW(
                    target,
                    WM_LBUTTONUP,
                    WPARAM(0),
                    make_lparam(last_p.x, last_p.y),
                )
            };
            return Err(InputError::new("stopped", "stopped"));
        }
        let cp = to_client(pt);
        last_p = cp;
        if let Err(err) = post_checked(
            target,
            WM_MOUSEMOVE,
            WPARAM(0x0001),
            make_lparam(cp.x, cp.y),
        ) {
            let _ = unsafe {
                PostMessageW(
                    target,
                    WM_LBUTTONUP,
                    WPARAM(0),
                    make_lparam(last_p.x, last_p.y),
                )
            };
            return Err(err);
        }
        on_move(pt);
        let target_time = Duration::from_secs_f64(pace * (i as f64));
        if let Some(left) = target_time.checked_sub(start.elapsed()) {
            thread::sleep(left.min(Duration::from_millis(20)));
        }
    }
    post_checked(
        target,
        WM_LBUTTONUP,
        WPARAM(0),
        make_lparam(last_p.x, last_p.y),
    )?;
    thread::sleep(FRAME_REST);
    Ok(())
}

pub fn execute_click(
    guard: &DesktopGuard,
    arg: &NativeClickArg,
    cancel: &Arc<AtomicBool>,
) -> Result<(), InputError> {
    let ClickArg {
        at,
        count,
        is_right,
        ref modifiers,
    } = arg.click;
    if count > 3 || !at[0].is_finite() || !at[1].is_finite() {
        return Err(InputError::new("invalid", "invalid click parameters"));
    }
    let (hwnd, bounds) = verify_target(arg.window_id, arg.pid)?;
    if at[0] < 0.0 || at[1] < 0.0 || at[0] > bounds.width as f64 || at[1] > bounds.height as f64 {
        return Err(InputError::new(
            "invalid",
            "click point lies outside window",
        ));
    }
    if !foreground_still_target(hwnd, arg.pid) {
        return Err(InputError::new(
            "user_active",
            "target window is not in front",
        ));
    }
    let mut cursor_restore = CursorRestoreGuard::capture();
    let sx = bounds.x + at[0].round() as i32;
    let sy = bounds.y + at[1].round() as i32;
    let _mods = ModifierGuard::press(guard, modifiers)?;
    send_mouse(
        guard,
        sx,
        sy,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE,
    )?;
    cursor_restore.note_sent(sx, sy);
    thread::sleep(FRAME_REST);
    let (down_flag, _up_flag) = if is_right {
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
    } else {
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
    };
    for c in 0..count {
        if cancel.load(Ordering::Relaxed) {
            return Err(InputError::new("stopped", "stopped"));
        }
        if !foreground_still_target(hwnd, arg.pid) {
            return Err(InputError::new(
                "user_active",
                "focus moved away during click",
            ));
        }
        send_mouse(guard, sx, sy, down_flag)?;
        let btn = ButtonGuard {
            guard,
            down: true,
            right: is_right,
            last_x: sx,
            last_y: sy,
        };
        thread::sleep(Duration::from_millis(25));
        drop(btn);
        if c + 1 < count {
            thread::sleep(Duration::from_millis(80));
        }
    }
    Ok(())
}

pub fn execute_keys(
    guard: &DesktopGuard,
    arg: &NativeKeysArg,
    cancel: &Arc<AtomicBool>,
) -> Result<(), InputError> {
    let (hwnd, _) = verify_target(arg.window_id, arg.pid)?;
    if !foreground_still_target(hwnd, arg.pid) {
        return Err(InputError::new(
            "user_active",
            "target window is not in front",
        ));
    }
    for kp in &arg.keys {
        if cancel.load(Ordering::Relaxed) {
            return Err(InputError::new("stopped", "stopped"));
        }
        if !foreground_still_target(hwnd, arg.pid) {
            return Err(InputError::new(
                "user_active",
                "focus moved away during keys",
            ));
        }
        press_one(guard, kp)?;
        thread::sleep(Duration::from_millis(12));
    }
    Ok(())
}

fn press_one(guard: &DesktopGuard, kp: &KeyPressArg) -> Result<(), InputError> {
    let _mods = ModifierGuard::press(guard, &kp.modifiers)?;
    if let Some(vk) = named_vk(&kp.key) {
        send_vk(guard, vk, false)?;
        thread::sleep(Duration::from_millis(12));
        send_vk(guard, vk, true)?;
        return Ok(());
    }
    let mut chars = kp.key.chars();
    let Some(ch) = chars.next() else {
        return Err(InputError::new("invalid", "empty key"));
    };
    if chars.next().is_some() {
        return Err(InputError::new(
            "invalid",
            format!("unknown key \"{}\"", kp.key),
        ));
    }
    if kp.modifiers.is_empty() && !ch.is_ascii_control() {
        return send_unicode_char(guard, ch);
    }
    let scan = unsafe { VkKeyScanW(ch as u16) };
    if scan == -1 {
        return send_unicode_char(guard, ch);
    }
    let vk = VIRTUAL_KEY((scan & 0xFF) as u16);
    let need_shift =
        ((scan >> 8) & 1) != 0 && !kp.modifiers.iter().any(|m| m.eq_ignore_ascii_case("shift"));
    if need_shift {
        send_vk(guard, VK_SHIFT, false)?;
    }
    let r = send_vk(guard, vk, false).and_then(|_| {
        thread::sleep(Duration::from_millis(12));
        send_vk(guard, vk, true)
    });
    if need_shift {
        let _ = send_vk(guard, VK_SHIFT, true);
    }
    r
}
