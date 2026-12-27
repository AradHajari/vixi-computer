//! Choose one chat only when neither it nor the real window is readily visible.
mod panel;

use std::collections::{HashMap, HashSet};
use std::mem::size_of;
use std::time::{Duration, Instant};

use vixi_protocol::{FloatMessage, OverlayEvent, OverlayStrings};
use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    MONITOR_DEFAULTTONULL,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Shell::{
    SHQueryUserNotificationState, QUNS_BUSY, QUNS_NOT_PRESENT, QUNS_PRESENTATION_MODE,
    QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetSystemMetrics, GetWindowLongPtrW,
    GetWindowRect, GetWindowThreadProcessId, IsWindowVisible, GWL_EXSTYLE, SM_REMOTECONTROL,
    SM_REMOTESESSION, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};

use crate::{gfx::Gfx, query_bounds, WinRect};
pub use panel::menu;
use panel::Panel;

const QUIET: Duration = Duration::from_secs(2);
const SETTLE: Duration = Duration::from_millis(1500);
const PAUSE_MS: f64 = 3000.;

fn may_share() -> bool {
    std::env::var("VIXI_COMPUTER_SHARED_FLOAT").as_deref() == Ok("1")
}

struct Chat {
    message: FloatMessage,
    host: Option<u32>,
    heard: Instant,
    eligible: Option<Instant>,
}

struct Shown {
    chat: String,
    card: u64,
    view: String,
    at: Instant,
}

#[derive(Default)]
pub struct Floating {
    chats: HashMap<String, Chat>,
    current: Option<String>,
    shown: Option<Shown>,
    checked: Option<Instant>,
    panel: Panel,
}

impl Floating {
    pub fn hear(
        &mut self,
        id: String,
        message: Option<FloatMessage>,
        gfx: &Gfx,
        strings: &OverlayStrings,
        reduced: bool,
    ) -> bool {
        let Some(mut message) = message else {
            self.chats.remove(&id);
            self.check();
            return false;
        };
        let picture = message.picture.take();
        let before = self.chats.remove(&id);
        let host = match &before {
            Some(chat) if chat.message.from == message.from => chat.host,
            _ => host(message.from),
        };
        let same = before.as_ref().is_some_and(|chat| {
            let last = &chat.message;
            last.view == message.view
                && last.window_id == message.window_id
                && last.bounds == message.bounds
                && last.from == message.from
                && last.has_card == message.has_card
                && last.is_watched == message.is_watched
        });
        self.chats.insert(
            id.clone(),
            Chat {
                message,
                host,
                heard: Instant::now(),
                eligible: before.and_then(|chat| chat.eligible),
            },
        );
        // A lock or remote session must suppress even a frame arriving between checks.
        if !same || self.check_due() || (picture.is_some() && Desk::is_private()) {
            self.check();
        }
        if self.current.as_ref() != Some(&id) {
            return false;
        }
        let message = &self.chats[&id].message;
        let still_shown = self
            .shown
            .as_ref()
            .is_some_and(|s| s.chat == id && s.view == message.view);
        if (picture.is_some() || still_shown)
            && self
                .panel
                .show(picture, message, gfx, strings, reduced)
                .is_some()
        {
            self.shown = Some(Shown {
                chat: id,
                card: message.card,
                view: message.view.clone(),
                at: Instant::now(),
            });
        }
        true
    }

    fn check_due(&self) -> bool {
        self.checked
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(500))
    }

    fn check(&mut self) {
        let now = Instant::now();
        self.checked = Some(now);
        self.chats.retain(|_, chat| now - chat.heard < QUIET);
        if !self.chats.is_empty() {
            let desk = Desk::read();
            for chat in self.chats.values_mut() {
                if desk.needed(chat) {
                    chat.eligible.get_or_insert(now);
                } else {
                    chat.eligible = None;
                }
            }
        }
        self.choose(now);
    }

    fn choose(&mut self, now: Instant) {
        let ready = |chat: &Chat| chat.eligible.is_some_and(|since| now - since >= SETTLE);
        let newest = self
            .chats
            .iter()
            .filter(|(_, chat)| ready(chat))
            .map(|(id, chat)| (id, chat.message.at))
            .max_by(|a, b| a.1.total_cmp(&b.1));
        let mine = self
            .current
            .as_ref()
            .and_then(|id| self.chats.get(id))
            .filter(|chat| ready(chat));
        let stay = mine
            .zip(newest)
            .is_some_and(|(mine, (_, at))| at - mine.message.at < PAUSE_MS);
        if !stay {
            self.current = newest.map(|(id, _)| id.clone());
        }
        // The last picture remains clickable while its successor is on the way.
        if self
            .shown
            .as_ref()
            .is_some_and(|s| !self.chats.get(&s.chat).is_some_and(ready) || now - s.at >= QUIET)
        {
            self.shown = None;
            self.panel.hide();
        }
    }

    pub fn tick(&mut self, gfx: &Gfx, strings: &OverlayStrings) {
        if !self.chats.is_empty()
            && (self.check_due() || self.shown.as_ref().is_some_and(|s| s.at.elapsed() >= QUIET))
        {
            self.check();
        }
        self.panel.tick(gfx, strings);
    }

    pub fn owns(&self, hwnd: HWND) -> bool {
        self.panel.hwnd == hwnd
    }

    pub fn interactive(&mut self, on: bool) {
        self.panel.interactive(on);
    }

    pub fn displayed(&self) -> Option<(String, u64, String)> {
        self.shown
            .as_ref()
            .map(|s| (s.chat.clone(), s.card, s.view.clone()))
    }

    pub fn input(
        &mut self,
        msg: u32,
        param: LPARAM,
        strings: &OverlayStrings,
        reduced: bool,
    ) -> Option<OverlayEvent> {
        let action = self.panel.input(msg, param, strings, reduced)?;
        self.action(action)
    }

    pub fn action(&mut self, action: &'static str) -> Option<OverlayEvent> {
        let (chat, card, view) = self.displayed()?;
        if action != "open" {
            self.chats.remove(&chat);
            self.check();
        }
        Some(OverlayEvent::FloatButton {
            chat,
            card,
            view,
            action,
        })
    }
}

fn pid(hwnd: HWND) -> u32 {
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid
}

fn ordinary(hwnd: HWND) -> bool {
    let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    unsafe {
        IsWindowVisible(hwnd).as_bool() && ex & (WS_EX_TOOLWINDOW.0 | WS_EX_TRANSPARENT.0) == 0
    }
}

// Include minimized and cloaked windows when identifying the host, but not when
// deciding what is visible. The MCP server itself usually has no window.
fn host(mut process: u32) -> Option<u32> {
    if process <= 1 {
        return None;
    }
    unsafe extern "system" fn collect(hwnd: HWND, arg: LPARAM) -> BOOL {
        if ordinary(hwnd) {
            (*(arg.0 as *mut HashSet<u32>)).insert(pid(hwnd));
        }
        BOOL(1)
    }
    let mut apps = HashSet::<u32>::new();
    let mut parents = HashMap::new();
    unsafe {
        EnumWindows(Some(collect), LPARAM((&mut apps as *mut _) as isize)).ok()?;
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    while process > 1 {
        if apps.contains(&process) {
            return Some(process);
        }
        process = parents.remove(&process)?;
    }
    None
}

struct Window {
    hwnd: HWND,
    pid: u32,
    rect: WinRect,
}

impl Window {
    // Chrome gives the outer window in DIPs, relative to its display's origin.
    // DWM's visible bounds omit the resize border. Allow either rectangle.
    fn browser_at(&self, bounds: [f64; 4]) -> bool {
        unsafe {
            let mut class = [0; 64];
            let n = GetClassNameW(self.hwnd, &mut class) as usize;
            if !String::from_utf16_lossy(&class[..n]).starts_with("Chrome_WidgetWin_") {
                return false;
            }
            let monitor = MonitorFromWindow(self.hwnd, MONITOR_DEFAULTTONEAREST);
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let mut outer = RECT::default();
            if !GetMonitorInfoW(monitor, &mut info).as_bool()
                || GetWindowRect(self.hwnd, &mut outer).is_err()
            {
                return false;
            }
            let scale = GetDpiForWindow(self.hwnd) as f64 / 96.;
            let area = info.rcMonitor;
            let b = self.rect;
            [
                outer,
                RECT {
                    left: b.x,
                    top: b.y,
                    right: b.x + b.w,
                    bottom: b.y + b.h,
                },
            ]
            .iter()
            .any(|r| {
                let [x, y, w, h] = bounds;
                let near = |v: i32, origin: i32, value: f64| {
                    ((v - origin) as f64 / scale + origin as f64 - value).abs() <= 2.
                };
                near(r.left, area.left, x)
                    && near(r.right, area.left, x + w)
                    && near(r.top, area.top, y)
                    && near(r.bottom, area.top, y + h)
            })
        }
    }
}

struct Desk {
    front: u32,
    presenting: bool,
    windows: Vec<Window>,
}

impl Desk {
    fn is_private() -> bool {
        crate::desktop::is_desktop_locked()
            || (!may_share()
                && unsafe {
                    GetSystemMetrics(SM_REMOTESESSION) != 0
                        || GetSystemMetrics(SM_REMOTECONTROL) != 0
                })
    }

    fn read() -> Self {
        unsafe extern "system" fn collect(hwnd: HWND, arg: LPARAM) -> BOOL {
            if ordinary(hwnd) && pid(hwnd) != std::process::id() {
                if let Some(rect) = query_bounds(hwnd).filter(|b| b.w > 1 && b.h > 1) {
                    (*(arg.0 as *mut Vec<Window>)).push(Window {
                        hwnd,
                        pid: pid(hwnd),
                        rect,
                    });
                }
            }
            BOOL(1)
        }
        let mut windows = Vec::new();
        let presenting = unsafe {
            Self::is_private()
                || matches!(
                    SHQueryUserNotificationState(),
                    Err(_)
                        | Ok(QUNS_PRESENTATION_MODE
                            | QUNS_RUNNING_D3D_FULL_SCREEN
                            | QUNS_BUSY
                            | QUNS_NOT_PRESENT)
                )
                || EnumWindows(Some(collect), LPARAM((&mut windows as *mut _) as isize)).is_err()
        };
        Self {
            front: pid(unsafe { GetForegroundWindow() }),
            presenting,
            windows,
        }
    }

    fn needed(&self, chat: &Chat) -> bool {
        let m = &chat.message;
        if self.presenting {
            return false;
        }
        if m.has_card {
            match chat.host {
                Some(host)
                    if self.front == host || m.is_watched && self.seen(|w| w.pid == host) =>
                {
                    return false
                }
                None if m.is_watched => return false,
                _ => {}
            }
        }
        if let Some(id) = m.window_id {
            return !self.seen(|w| w.hwnd.0 as u64 == id);
        }
        !m.bounds.is_some_and(|b| self.seen(|w| w.browser_at(b)))
    }

    // EnumWindows gives front to back order. Sample the same 12 x 12 points as
    // macOS, counting each covered point once, even under several windows.
    fn seen(&self, meant: impl Fn(&Window) -> bool) -> bool {
        self.windows.iter().enumerate().any(|(index, window)| {
            if !meant(window) {
                return false;
            }
            let b = window.rect;
            let mut free = 0;
            for row in 0..12 {
                for col in 0..12 {
                    let x = b.x + (2 * col + 1) * b.w / 24;
                    let y = b.y + (2 * row + 1) * b.h / 24;
                    if !self.windows[..index].iter().any(|w| {
                        let r = w.rect;
                        x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h
                    }) && !unsafe { MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONULL) }
                        .is_invalid()
                    {
                        free += 1;
                    }
                }
            }
            free >= 72
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(now: Instant, at: f64) -> Chat {
        Chat {
            message: FloatMessage {
                from: 12,
                card: 2,
                has_card: true,
                is_watched: false,
                is_lost: false,
                view: "document".into(),
                kind: "window".into(),
                title: "Notebook".into(),
                at,
                place: 1,
                count: 1,
                bounds: None,
                pid: Some(123),
                window_id: Some(100),
                picture: None,
            },
            host: Some(12),
            heard: now,
            eligible: Some(now),
        }
    }

    #[test]
    fn foreground_chat_only_counts_if_it_can_show_a_card() {
        let mut chat = chat(Instant::now(), 0.);
        let mut desk = Desk {
            front: 12,
            presenting: false,
            windows: vec![],
        };
        assert!(!desk.needed(&chat));
        chat.message.has_card = false;
        assert!(desk.needed(&chat));
        desk.presenting = true;
        assert!(!desk.needed(&chat));
    }

    #[test]
    fn settles_then_stays_with_the_current_chat_until_it_pauses() {
        let now = Instant::now();
        let mut f = Floating::default();
        f.chats.insert("a".into(), chat(now, 100.));
        f.choose(now);
        assert!(f.current.is_none());
        let ready = now + SETTLE;
        f.choose(ready);
        f.shown = Some(Shown {
            chat: "a".into(),
            card: 1,
            view: "previous".into(),
            at: ready,
        });
        f.chats.insert("b".into(), chat(now, 3099.));
        f.choose(ready);
        assert_eq!(f.current.as_deref(), Some("a"));
        f.chats.get_mut("b").unwrap().message.at = 3100.;
        f.choose(ready);
        assert_eq!(f.current.as_deref(), Some("b"));
        assert!(
            matches!(f.action("open"), Some(OverlayEvent::FloatButton { chat, card: 1, view, .. })
            if chat == "a" && view == "previous")
        );
        f.choose(ready + QUIET);
        assert!(f.displayed().is_none());
    }
}
