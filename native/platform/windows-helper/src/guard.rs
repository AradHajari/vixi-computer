use std::collections::HashMap;
use std::mem::size_of;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc, Arc, Mutex, OnceLock,
};
use std::thread;
use std::time::{Duration, Instant};

use vixi_protocol::{ChosenWindow, HelperEvent, LeftApp};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, VIRTUAL_KEY, VK_LMENU, VK_LWIN,
    VK_MENU, VK_RMENU, VK_RWIN, VK_TAB,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetForegroundWindow, GetMessageW, PostThreadMessageW,
    SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, EVENT_SYSTEM_FOREGROUND, HHOOK,
    KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT, WH_KEYBOARD_LL, WH_MOUSE_LL, WINEVENT_OUTOFCONTEXT,
    WINEVENT_SKIPOWNPROCESS, WM_APP, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_QUIT, WM_RBUTTONDOWN,
    WM_SYSKEYDOWN, WM_SYSKEYUP,
};

use crate::win32::{
    bring_forward, foreground_window, hwnd_from_u64, hwnd_to_u64, is_valid_window,
    pid_matches_window, process_image_path, resolve_effective_pid, system_idle_ms,
    window_at_screen_point, window_pid,
};

pub const VIXI_EXTRA_INFO: usize = 0x5649_5849;
const VIXI_REPLAY_INFO: usize = 0x5649_5852;
const KEY_HOLD_LIMIT: Duration = Duration::from_secs(5);
const CHOICE_WINDOW: Duration = Duration::from_secs(1);

const WM_VIXI_SYNC: u32 = WM_APP + 1;

#[derive(Clone)]
struct GuardEntry {
    hold_id: u64,
    app_id: String,
    pid: Option<u32>,
}

impl GuardEntry {
    fn matches(&self, pid: u32) -> bool {
        if self.pid == Some(pid) {
            return true;
        }
        if let Some(path) = process_image_path(pid) {
            let lower = path.to_lowercase();
            let want = self.app_id.to_lowercase();
            return lower == want
                || lower.ends_with(&format!("\\{want}"))
                || lower.ends_with(&format!("\\{want}.exe"));
        }
        false
    }
}

#[derive(Clone, Copy)]
struct BufferedKey {
    vk: u16,
    scan: u16,
    flags: u32,
}

struct ActiveKeyHold {
    holds_keys: bool,
    prior_hwnd: Option<u64>,
    started: Instant,
    keys: Vec<BufferedKey>,
}

struct GuardState {
    kept: HashMap<u64, GuardEntry>,
    lifts: HashMap<u64, ActiveKeyHold>,
    users_front: Option<(u32, u64)>,
    chose_at: Option<Instant>,
    chose_pid: Option<u32>,
    last_user_input_tick: u64,
    last_vixi_input_tick: u64,
    event_sink: Option<Arc<dyn Fn(HelperEvent) + Send + Sync>>,
}

impl GuardState {
    fn new() -> Self {
        Self {
            kept: HashMap::new(),
            lifts: HashMap::new(),
            users_front: foreground_window(),
            chose_at: None,
            chose_pid: None,
            last_user_input_tick: 0,
            last_vixi_input_tick: 0,
            event_sink: None,
        }
    }

    fn holding_keys_now(&mut self) -> bool {
        let now = Instant::now();
        // Expire any hold older than KEY_HOLD_LIMIT, discarding buffered keys safely.
        for hold in self.lifts.values_mut() {
            if hold.holds_keys && now.duration_since(hold.started) >= KEY_HOLD_LIMIT {
                hold.holds_keys = false;
                hold.keys.clear();
            }
        }
        self.lifts.values().any(|h| h.holds_keys)
    }

    fn is_kept_pid(&self, pid: u32) -> Option<u64> {
        self.kept
            .values()
            .find(|e| e.matches(pid))
            .map(|e| e.hold_id)
    }

    fn emit(&self, ev: HelperEvent) {
        if let Some(ref sink) = self.event_sink {
            sink(ev);
        }
    }
}

static STATE: OnceLock<Mutex<GuardState>> = OnceLock::new();
static HOOK_ACTIVE: AtomicBool = AtomicBool::new(false);
static NEXT_HOLD_ID: AtomicU64 = AtomicU64::new(1);

fn state() -> &'static Mutex<GuardState> {
    STATE.get_or_init(|| Mutex::new(GuardState::new()))
}

pub struct DesktopGuard {
    thread_id: u32,
}

impl DesktopGuard {
    pub fn spawn(sink: Arc<dyn Fn(HelperEvent) + Send + Sync>) -> Self {
        {
            let mut s = state().lock().unwrap();
            s.event_sink = Some(sink);
        }
        let (tx, rx) = mpsc::channel::<u32>();
        thread::Builder::new()
            .name("vixi-guard".into())
            .spawn(move || guard_thread(tx))
            .expect("spawn guard thread");
        let thread_id = rx.recv().unwrap_or(0);
        Self { thread_id }
    }

    pub fn note_vixi_input(&self) {
        let mut s = state().lock().unwrap();
        s.last_vixi_input_tick = unsafe { GetTickCount64() };
    }

    pub fn idle_ms(&self) -> u64 {
        let now = unsafe { GetTickCount64() };
        let s = state().lock().unwrap();
        // If we have buffered user keys, the user is actively typing.
        if s.lifts.values().any(|h| !h.keys.is_empty()) {
            return 0;
        }
        let hook_idle = if HOOK_ACTIVE.load(Ordering::Relaxed) && s.last_user_input_tick > 0 {
            Some(now.saturating_sub(s.last_user_input_tick))
        } else {
            None
        };
        let sys_idle = system_idle_ms();
        match hook_idle {
            Some(h) => {
                // If Vixi injected input more recently than GetLastInputInfo, trust the hook's user-only idle.
                if s.last_vixi_input_tick > 0
                    && now.saturating_sub(s.last_vixi_input_tick) <= sys_idle + 50
                {
                    h
                } else {
                    sys_idle.min(h)
                }
            }
            None => sys_idle,
        }
    }

    pub fn keep_back(&self, app_id: String, pid: Option<u32>) -> u64 {
        let hold_id = NEXT_HOLD_ID.fetch_add(1, Ordering::Relaxed);
        let mut s = state().lock().unwrap();
        if s.users_front.is_none() {
            s.users_front = foreground_window();
        }
        s.kept.insert(
            hold_id,
            GuardEntry {
                hold_id,
                app_id,
                pid,
            },
        );
        hold_id
    }

    pub fn let_forward(&self, holds_keys: bool) -> Result<u64, String> {
        if holds_keys && !HOOK_ACTIVE.load(Ordering::Relaxed) {
            return Err("low-level keyboard hook is not active".into());
        }
        let hold_id = NEXT_HOLD_ID.fetch_add(1, Ordering::Relaxed);
        let prior = foreground_window().map(|(_, w)| w);
        let mut s = state().lock().unwrap();
        s.lifts.insert(
            hold_id,
            ActiveKeyHold {
                holds_keys,
                prior_hwnd: prior,
                started: Instant::now(),
                keys: Vec::new(),
            },
        );
        Ok(hold_id)
    }

    pub fn end_hold(&self, hold_id: u64) {
        let mut replay: Vec<BufferedKey> = Vec::new();
        let mut prior_hwnd: Option<u64> = None;
        let mut had_keys = false;
        {
            let mut s = state().lock().unwrap();
            s.kept.remove(&hold_id);
            if let Some(hold) = s.lifts.remove(&hold_id) {
                had_keys = hold.holds_keys;
                prior_hwnd = hold.prior_hwnd;
                if hold.holds_keys && hold.started.elapsed() < KEY_HOLD_LIMIT {
                    replay = hold.keys;
                }
                if !hold.holds_keys {
                    // Focus is intended to stay with the new foreground window.
                    s.users_front = foreground_window();
                }
            }
        }
        // Only replay buffered keys if the exact prior user window is verified back in front.
        if had_keys && !replay.is_empty() {
            let fg = unsafe { GetForegroundWindow() };
            let fg_id = hwnd_to_u64(fg);
            if prior_hwnd == Some(fg_id) && is_valid_window(fg) {
                replay_keys(&replay);
            }
        }
    }

    pub fn shutdown(&self) {
        if self.thread_id != 0 {
            unsafe {
                let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }
}

fn replay_keys(keys: &[BufferedKey]) {
    let mut inputs: Vec<INPUT> = Vec::with_capacity(keys.len());
    for k in keys {
        let mut flags = KEYBD_EVENT_FLAGS(0);
        if (k.flags & 0x01) != 0 {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if (k.flags & 0x80) != 0 {
            flags |= KEYEVENTF_KEYUP;
        }
        let _ = KEYEVENTF_SCANCODE;
        inputs.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(k.vk),
                    wScan: k.scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: VIXI_REPLAY_INFO,
                },
            },
        });
    }
    if !inputs.is_empty() {
        unsafe {
            SendInput(&inputs, size_of::<INPUT>() as i32);
        }
    }
}

fn guard_thread(ready: mpsc::Sender<u32>) {
    let tid = unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
    let kb_hook: HHOOK =
        unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(kb_proc), None, 0) }.unwrap_or_default();
    let ms_hook: HHOOK =
        unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0) }.unwrap_or_default();
    let ev_hook: HWINEVENTHOOK = unsafe {
        SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            None,
            Some(win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        )
    };
    HOOK_ACTIVE.store(!kb_hook.0.is_null(), Ordering::Relaxed);
    let _ = ready.send(tid);

    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, HWND::default(), 0, 0) }.as_bool() {
        if msg.message == WM_VIXI_SYNC {
            continue;
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    HOOK_ACTIVE.store(false, Ordering::Relaxed);
    unsafe {
        if !kb_hook.0.is_null() {
            let _ = UnhookWindowsHookEx(kb_hook);
        }
        if !ms_hook.0.is_null() {
            let _ = UnhookWindowsHookEx(ms_hook);
        }
        if !ev_hook.0.is_null() {
            let _ = UnhookWinEvent(ev_hook);
        }
    }
}

unsafe extern "system" fn kb_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        let msg = wparam.0 as u32;
        let is_vixi = info.dwExtraInfo == VIXI_EXTRA_INFO || info.dwExtraInfo == VIXI_REPLAY_INFO;
        if !is_vixi {
            let now_tick = GetTickCount64();
            let mut s = state().lock().unwrap();
            s.last_user_input_tick = now_tick;
            let vk = info.vkCode as u16;
            // Detect intentional user app-switch shortcuts (Alt+Tab, Win key).
            let alt_down = (info.flags.0 & 0x20) != 0;
            let is_switch = (alt_down && vk == VK_TAB.0)
                || vk == VK_LWIN.0
                || vk == VK_RWIN.0
                || (vk == VK_MENU.0 || vk == VK_LMENU.0 || vk == VK_RMENU.0);
            if is_switch && (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) {
                s.chose_at = Some(Instant::now());
                s.chose_pid = None;
            }
            if s.holding_keys_now()
                && matches!(msg, WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP)
            {
                // Buffer into the active key-hold transaction and suppress delivery to agent's foreground window.
                if let Some(hold) = s.lifts.values_mut().find(|h| h.holds_keys) {
                    if hold.keys.len() < 256 {
                        let up_flag = if msg == WM_KEYUP || msg == WM_SYSKEYUP {
                            0x80
                        } else {
                            0
                        };
                        hold.keys.push(BufferedKey {
                            vk,
                            scan: info.scanCode as u16,
                            flags: (info.flags.0 & 0x01) | up_flag,
                        });
                    }
                    return LRESULT(1);
                }
            }
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
        if info.dwExtraInfo != VIXI_EXTRA_INFO {
            let now_tick = GetTickCount64();
            let msg = wparam.0 as u32;
            let mut s = state().lock().unwrap();
            s.last_user_input_tick = now_tick;
            if msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN {
                let hit = window_at_screen_point(info.pt);
                if let Some((hit_pid, hit_hwnd)) = hit {
                    s.chose_at = Some(Instant::now());
                    s.chose_pid = Some(hit_pid);
                    if let Some(hold_id) = s.is_kept_pid(hit_pid) {
                        s.emit(HelperEvent {
                            event: "keepBack",
                            hold_id,
                            chosen: Some(ChosenWindow {
                                pid: hit_pid,
                                window_id: Some(hit_hwnd),
                            }),
                            left: None,
                        });
                    } else if let Some((prev_pid, _)) = s.users_front {
                        if prev_pid != hit_pid {
                            if let Some(hold_id) = s.is_kept_pid(prev_pid) {
                                s.emit(HelperEvent {
                                    event: "keepBack",
                                    hold_id,
                                    chosen: None,
                                    left: Some(LeftApp { pid: prev_pid }),
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

unsafe extern "system" fn win_event_proc(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    _id_object: i32,
    _id_child: i32,
    _event_thread: u32,
    _event_time: u32,
) {
    if event != EVENT_SYSTEM_FOREGROUND || hwnd.0.is_null() {
        return;
    }
    let Some(pid) = resolve_effective_pid(hwnd).or_else(|| window_pid(hwnd)) else {
        return;
    };
    let wid = hwnd_to_u64(hwnd);
    let restore_target: Option<(u32, u64)> = {
        let mut s = state().lock().unwrap();
        if !s.lifts.is_empty() {
            return;
        }
        let is_kept = s.is_kept_pid(pid).is_some();
        let chosen = s
            .chose_at
            .map(|t| {
                t.elapsed() < CHOICE_WINDOW && (s.chose_pid.is_none() || s.chose_pid == Some(pid))
            })
            .unwrap_or(false);
        if is_kept && !chosen {
            if let Some((u_pid, u_win)) = s.users_front {
                if u_pid != pid
                    && is_valid_window(hwnd_from_u64(u_win))
                    && pid_matches_window(hwnd_from_u64(u_win), u_pid)
                {
                    Some((u_pid, u_win))
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            s.users_front = Some((pid, wid));
            None
        }
    };
    if let Some((u_pid, u_win)) = restore_target {
        thread::spawn(move || {
            let _ = bring_forward(u_pid, Some(u_win));
        });
    }
}
