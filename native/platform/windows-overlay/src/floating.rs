//! Choose one chat only when neither it nor the real window is readily visible.
mod panel;

use std::collections::{HashMap, HashSet};
use std::mem::size_of;
use std::time::{Duration, Instant};

use vixi_protocol::{FloatMessage, OverlayEvent, OverlayStrings};
use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, POINT};
use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONULL};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::UI::Shell::{
    SHQueryUserNotificationState, QUNS_BUSY, QUNS_NOT_PRESENT, QUNS_PRESENTATION_MODE,
    QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetWindowLongPtrW, GetWindowThreadProcessId, IsWindowVisible,
    GWL_EXSTYLE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};

use crate::{gfx::Gfx, query_bounds, WinRect};
pub use panel::menu;
use panel::Panel;

const QUIET: Duration = Duration::from_secs(2);
const SETTLE: Duration = Duration::from_millis(1500);
const PAUSE_MS: f64 = 3000.;

struct Chat {
    message: FloatMessage,
    host: Option<u32>,
    heard: Instant,
    eligible: Option<Instant>,
}

#[derive(Default)]
pub struct Floating {
    chats: HashMap<String, Chat>,
    pub current: Option<String>,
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
        if self.current.as_ref() == Some(&id)
            && before
                .as_ref()
                .is_some_and(|old| old.message.view != message.view)
        {
            self.panel.hide();
        }
        self.chats.insert(
            id.clone(),
            Chat {
                message,
                host,
                heard: Instant::now(),
                eligible: before.and_then(|chat| chat.eligible),
            },
        );
        self.check();
        if self.current.as_ref() != Some(&id) {
            return false;
        }
        if let Some(picture) = picture {
            let chat = &self.chats[&id];
            self.panel
                .show(picture, &chat.message, gfx, strings, reduced);
        }
        true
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
        let newest = self
            .chats
            .iter()
            .filter(|(_, chat)| chat.eligible.is_some_and(|since| now - since >= SETTLE))
            .map(|(id, chat)| (id, chat.message.at))
            .max_by(|a, b| a.1.total_cmp(&b.1));
        let mine = self
            .current
            .as_ref()
            .and_then(|id| self.chats.get(id))
            .filter(|chat| chat.eligible.is_some_and(|since| now - since >= SETTLE));
        if let (Some(mine), Some((_, at))) = (mine, newest) {
            if at - mine.message.at < PAUSE_MS {
                return;
            }
        }
        let next = newest.map(|(id, _)| id.clone());
        if self.current != next {
            self.panel.hide();
            self.current = next;
        }
    }

    pub fn tick(&mut self, gfx: &Gfx, strings: &OverlayStrings) {
        if !self.chats.is_empty()
            && self
                .checked
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(500))
        {
            self.check();
        }
        self.panel.tick(gfx, strings);
    }

    pub fn owns(&self, hwnd: HWND) -> bool {
        self.panel.hwnd == hwnd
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
        let chat = self.current.clone()?;
        if action != "open" {
            self.chats.remove(&chat);
            self.check();
        }
        Some(OverlayEvent::FloatButton { chat, action })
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

struct Desk {
    front: u32,
    presenting: bool,
    windows: Vec<Window>,
}

impl Desk {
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
            matches!(
                SHQueryUserNotificationState(),
                Ok(QUNS_PRESENTATION_MODE
                    | QUNS_RUNNING_D3D_FULL_SCREEN
                    | QUNS_BUSY
                    | QUNS_NOT_PRESENT)
            ) || EnumWindows(Some(collect), LPARAM((&mut windows as *mut _) as isize)).is_err()
        };
        Self {
            front: pid(unsafe { GetForegroundWindow() }),
            presenting,
            windows,
        }
    }

    fn needed(&self, chat: &Chat) -> bool {
        let m = &chat.message;
        if self.presenting || m.is_in_front == Some(true) {
            return false;
        }
        match chat.host {
            Some(host) if self.front == host || m.is_watched && self.seen(|w| w.pid == host) => {
                return false
            }
            None if m.is_watched => return false,
            _ => {}
        }
        !m.window_id
            .is_some_and(|id| self.seen(|w| w.hwnd.0 as u64 == id))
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
