use std::collections::HashSet;
use std::ffi::OsString;
use std::mem::size_of;
use std::os::windows::ffi::OsStringExt;
use std::path::Path;

use windows::core::PWSTR;
use windows::Win32::Foundation::{BOOL, CloseHandle, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::System::RemoteDesktop::{
    WTSFreeMemory, WTSQuerySessionInformationW, WTSConnectState, WTSSessionInfoEx, WTSActive,
    WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSINFOEXW,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
};
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, EnumChildWindows, EnumWindows, GetAncestor, GetClassNameW,
    GetForegroundWindow, GetLayeredWindowAttributes, GetWindow, GetWindowLongPtrW,
    GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindow, IsWindowVisible, PostMessageW, SetForegroundWindow, ShowWindowAsync,
    ASFW_ANY, GA_ROOT, GWL_EXSTYLE, GW_ENABLEDPOPUP, GW_HWNDPREV, LWA_ALPHA, SW_RESTORE,
    WM_CLOSE, WS_EX_LAYERED, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WinRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl WinRect {
    pub fn contains_pt(&self, px: i32, py: i32) -> bool {
        px >= self.x && py >= self.y && px < self.x + self.width && py < self.y + self.height
    }
}

pub fn hwnd_from_u64(id: u64) -> HWND {
    HWND(id as usize as *mut _)
}

pub fn hwnd_to_u64(hwnd: HWND) -> u64 {
    hwnd.0 as usize as u64
}

pub fn is_valid_window(hwnd: HWND) -> bool {
    !hwnd.0.is_null() && unsafe { IsWindow(hwnd).as_bool() }
}

pub fn is_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    let hr = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut _,
            size_of::<u32>() as u32,
        )
    };
    hr.is_ok() && cloaked != 0
}

/// Canonical physical desktop bounds of a window (DWM extended frame bounds, matching cua-driver).
pub fn window_bounds(hwnd: HWND) -> Option<WinRect> {
    if !is_valid_window(hwnd) {
        return None;
    }
    let mut rect = RECT::default();
    let dwm_ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut _,
            size_of::<RECT>() as u32,
        )
        .is_ok()
    };
    if !dwm_ok {
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
            return None;
        }
    }
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if width <= 0 || height <= 0 {
        return None;
    }
    Some(WinRect { x: rect.left, y: rect.top, width, height })
}

pub fn window_pid(hwnd: HWND) -> Option<u32> {
    if !is_valid_window(hwnd) {
        return None;
    }
    let mut pid: u32 = 0;
    let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if tid == 0 || pid == 0 {
        None
    } else {
        Some(pid)
    }
}

pub fn window_tid_pid(hwnd: HWND) -> Option<(u32, u32)> {
    if !is_valid_window(hwnd) {
        return None;
    }
    let mut pid: u32 = 0;
    let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if tid == 0 || pid == 0 {
        None
    } else {
        Some((tid, pid))
    }
}

pub fn window_title(hwnd: HWND) -> String {
    if !is_valid_window(hwnd) {
        return String::new();
    }
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 {
        return String::new();
    }
    let mut buf = vec![0u16; (len as usize) + 1];
    let copied = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if copied <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..copied as usize])
}

pub fn window_class(hwnd: HWND) -> String {
    if !is_valid_window(hwnd) {
        return String::new();
    }
    let mut buf = [0u16; 256];
    let copied = unsafe { GetClassNameW(hwnd, &mut buf) };
    if copied <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..copied as usize])
}

pub fn process_image_path(pid: u32) -> Option<String> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
    }
    .is_ok();
    let _ = unsafe { CloseHandle(handle) };
    if !ok || len == 0 {
        return None;
    }
    let os = OsString::from_wide(&buf[..len as usize]);
    Some(os.to_string_lossy().into_owned())
}

pub fn process_exe_name(pid: u32) -> Option<String> {
    let path = process_image_path(pid)?;
    Path::new(&path)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
}

/// For UWP apps hosted inside ApplicationFrameHost.exe, resolve the real child app PID.
pub fn resolve_effective_pid(hwnd: HWND) -> Option<u32> {
    let host_pid = window_pid(hwnd)?;
    let is_frame_host = process_exe_name(host_pid)
        .map(|n| n.eq_ignore_ascii_case("ApplicationFrameHost.exe"))
        .unwrap_or(false);
    if !is_frame_host {
        return Some(host_pid);
    }
    struct Search {
        host_pid: u32,
        found_pid: Option<u32>,
    }
    unsafe extern "system" fn cb(child: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut Search);
        let mut cpid: u32 = 0;
        GetWindowThreadProcessId(child, Some(&mut cpid));
        if cpid != 0 && cpid != state.host_pid {
            state.found_pid = Some(cpid);
            return BOOL(0);
        }
        BOOL(1)
    }
    let mut search = Search { host_pid, found_pid: None };
    let _ = unsafe { EnumChildWindows(hwnd, Some(cb), LPARAM(&mut search as *mut _ as isize)) };
    Some(search.found_pid.unwrap_or(host_pid))
}

pub fn pid_matches_window(hwnd: HWND, expected_pid: u32) -> bool {
    let direct = window_pid(hwnd);
    if direct == Some(expected_pid) {
        return true;
    }
    resolve_effective_pid(hwnd) == Some(expected_pid)
}

pub fn foreground_window() -> Option<(u32, u64)> {
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.0.is_null() {
        return None;
    }
    let pid = resolve_effective_pid(hwnd).or_else(|| window_pid(hwnd))?;
    Some((pid, hwnd_to_u64(hwnd)))
}

pub fn system_idle_ms() -> u64 {
    let mut info = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    if !unsafe { GetLastInputInfo(&mut info).as_bool() } {
        return 0;
    }
    let now_tick = (unsafe { GetTickCount64() } & 0xFFFF_FFFF) as u32;
    now_tick.wrapping_sub(info.dwTime) as u64
}

/// Fail-closed lock and interactive desktop verification:
/// requires active WTS session, unlocked session flags, AND accessible "Default" input desktop.
pub fn is_desktop_locked() -> bool {
    unsafe {
        // 1. Check WTS connection state is Active.
        let mut conn_ptr = PWSTR::null();
        let mut conn_bytes: u32 = 0;
        let conn_ok = WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            WTS_CURRENT_SESSION,
            WTSConnectState,
            &mut conn_ptr,
            &mut conn_bytes,
        )
        .is_ok();
        if !conn_ok || conn_ptr.0.is_null() || (conn_bytes as usize) < size_of::<i32>() {
            if !conn_ptr.0.is_null() {
                WTSFreeMemory(conn_ptr.0 as *mut _);
            }
            return true;
        }
        let conn_state = *(conn_ptr.0 as *const i32);
        WTSFreeMemory(conn_ptr.0 as *mut _);
        if conn_state != WTSActive.0 {
            return true;
        }

        // 2. Check WTS session lock flag (WTS_SESSIONSTATE_LOCK == 0 on Windows 8+).
        let mut info_ptr = PWSTR::null();
        let mut info_bytes: u32 = 0;
        let info_ok = WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut info_ptr,
            &mut info_bytes,
        )
        .is_ok();
        if !info_ok || info_ptr.0.is_null() || (info_bytes as usize) < size_of::<WTSINFOEXW>() {
            if !info_ptr.0.is_null() {
                WTSFreeMemory(info_ptr.0 as *mut _);
            }
            return true;
        }
        let ex = &*(info_ptr.0 as *const WTSINFOEXW);
        let level = ex.Level;
        let flags = ex.Data.WTSInfoExLevel1.SessionFlags;
        WTSFreeMemory(info_ptr.0 as *mut _);
        // WTS_SESSIONSTATE_LOCK = 0, WTS_SESSIONSTATE_UNLOCK = 1, WTS_SESSIONSTATE_UNKNOWN = 0xFFFFFFFF
        if level != 1 || flags != 1 {
            return true;
        }

        // 3. Check active input desktop is "Default" (not Winlogon / UAC secure desktop / Screen-saver).
        let desk = match OpenInputDesktop(
            Default::default(),
            false,
            windows::Win32::System::StationsAndDesktops::DESKTOP_ACCESS_FLAGS(0x0001),
        ) {
            Ok(h) if !h.is_invalid() => h,
            _ => return true,
        };
        let mut name_buf = [0u16; 128];
        let mut needed: u32 = 0;
        let got_name = GetUserObjectInformationW(
            windows::Win32::Foundation::HANDLE(desk.0),
            UOI_NAME,
            Some(name_buf.as_mut_ptr() as *mut _),
            (name_buf.len() * 2) as u32,
            Some(&mut needed),
        )
        .is_ok();
        let _ = CloseDesktop(desk);
        if !got_name {
            return true;
        }
        let nul = name_buf.iter().position(|&c| c == 0).unwrap_or(name_buf.len());
        let desk_name = String::from_utf16_lossy(&name_buf[..nul]);
        !desk_name.eq_ignore_ascii_case("Default")
    }
}

pub fn is_window_transparent_clickthrough(hwnd: HWND) -> bool {
    let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    if (ex & WS_EX_LAYERED.0) != 0 {
        let mut alpha: u8 = 255;
        let mut flags = windows::Win32::UI::WindowsAndMessaging::LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
        if unsafe { GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut flags)) }.is_ok() {
            if (flags.0 & LWA_ALPHA.0) != 0 && alpha == 0 {
                return true;
            }
        }
    }
    false
}

/// Enumerate all visible, non-cloaked top-level apps currently drawn on screen (for full_screen privacy checks).
pub fn screen_apps() -> Vec<(String, String)> {
    struct Collect {
        seen: HashSet<(String, String)>,
        out: Vec<(String, String)>,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut Collect);
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() || is_cloaked(hwnd) {
            return BOOL(1);
        }
        if is_window_transparent_clickthrough(hwnd) {
            return BOOL(1);
        }
        let Some(bounds) = window_bounds(hwnd) else {
            return BOOL(1);
        };
        if bounds.width <= 1 || bounds.height <= 1 {
            return BOOL(1);
        }
        let host_pid = match window_pid(hwnd) {
            Some(p) => p,
            None => return BOOL(1),
        };
        let eff_pid = resolve_effective_pid(hwnd).unwrap_or(host_pid);
        for pid in [host_pid, eff_pid] {
            if let Some(path) = process_image_path(pid) {
                let name = Path::new(&path)
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| path.clone());
                let pair = (path, name);
                if state.seen.insert(pair.clone()) {
                    state.out.push(pair);
                }
            }
        }
        BOOL(1)
    }
    let mut collect = Collect { seen: HashSet::new(), out: Vec::new() };
    let _ = unsafe { EnumWindows(Some(cb), LPARAM(&mut collect as *mut _ as isize)) };
    collect.out
}

/// Whether window-local physical point `(at_x, at_y)` is uncovered by any window above `hwnd`.
pub fn cover_at(
    expected_pid: u32,
    window_id: u64,
    at_x: f64,
    at_y: f64,
    ignore_pid: Option<u32>,
    any_above: bool,
) -> bool {
    let hwnd = hwnd_from_u64(window_id);
    if !is_valid_window(hwnd)
        || !unsafe { IsWindowVisible(hwnd).as_bool() }
        || unsafe { IsIconic(hwnd).as_bool() }
        || is_cloaked(hwnd)
    {
        return false;
    }
    if !pid_matches_window(hwnd, expected_pid) {
        return false;
    }
    let Some(bounds) = window_bounds(hwnd) else {
        return false;
    };
    if !at_x.is_finite() || !at_y.is_finite() {
        return false;
    }
    let px = bounds.x + at_x.round() as i32;
    let py = bounds.y + at_y.round() as i32;
    if !bounds.contains_pt(px, py) {
        return false;
    }

    let own_pid = std::process::id();
    let target_topmost =
        (unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32 & WS_EX_TOPMOST.0) != 0;

    // Walk all windows ABOVE `hwnd` in Z-order (GW_HWNDPREV walks toward top of Z-order).
    let mut cur = unsafe { GetWindow(hwnd, GW_HWNDPREV) }.ok();
    let mut steps = 0;
    while let Some(above) = cur {
        if above.0.is_null() || steps > 2000 {
            break;
        }
        steps += 1;
        cur = unsafe { GetWindow(above, GW_HWNDPREV) }.ok();

        if !unsafe { IsWindowVisible(above).as_bool() }
            || unsafe { IsIconic(above).as_bool() }
            || is_cloaked(above)
        {
            continue;
        }
        let ex = unsafe { GetWindowLongPtrW(above, GWL_EXSTYLE) } as u32;
        if (ex & WS_EX_TRANSPARENT.0) != 0 && (ex & WS_EX_LAYERED.0) != 0 {
            // Click-through layered overlay (like Vixi's own glass surface or OS decorators)
            if let Some(p) = window_pid(above) {
                if Some(p) == ignore_pid || p == own_pid {
                    continue;
                }
            }
        }
        if is_window_transparent_clickthrough(above) {
            continue;
        }
        let other_pid = match resolve_effective_pid(above).or_else(|| window_pid(above)) {
            Some(p) => p,
            None => return false, // fail closed on unreadable owner
        };
        if Some(other_pid) == ignore_pid || other_pid == own_pid {
            continue;
        }
        let Some(other_bounds) = window_bounds(above) else {
            continue;
        };
        if !other_bounds.contains_pt(px, py) {
            continue;
        }
        let other_topmost = (ex & WS_EX_TOPMOST.0) != 0;
        let same_app = other_pid == expected_pid || window_pid(above) == Some(expected_pid);
        if any_above || same_app || (other_topmost && !target_topmost) {
            return false;
        }
    }
    true
}

pub fn bring_forward(pid: u32, window_id: Option<u64>) -> bool {
    let hwnd = match window_id {
        Some(id) => {
            let h = hwnd_from_u64(id);
            if !is_valid_window(h) || !pid_matches_window(h, pid) {
                return false;
            }
            h
        }
        None => match top_window_of_pid(pid) {
            Some(h) => h,
            None => return false,
        },
    };
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindowAsync(hwnd, SW_RESTORE);
        }
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        let _ = SetForegroundWindow(hwnd);
        // Verify foreground actually landed on hwnd (or owned popup of hwnd).
        let fg = GetForegroundWindow();
        fg == hwnd || GetAncestor(fg, GA_ROOT) == hwnd || pid_matches_window(fg, pid)
    }
}

pub fn top_window_of_pid(pid: u32) -> Option<HWND> {
    struct Search {
        pid: u32,
        found: Option<HWND>,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut Search);
        if IsWindowVisible(hwnd).as_bool() && !is_cloaked(hwnd) && pid_matches_window(hwnd, state.pid) {
            if let Some(b) = window_bounds(hwnd) {
                if b.width > 10 && b.height > 10 {
                    state.found = Some(hwnd);
                    return BOOL(0);
                }
            }
        }
        BOOL(1)
    }
    let mut search = Search { pid, found: None };
    let _ = unsafe { EnumWindows(Some(cb), LPARAM(&mut search as *mut _ as isize)) };
    search.found
}

pub fn quit_pid(pid: u32) -> bool {
    struct Collect {
        pid: u32,
        sent: bool,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut Collect);
        if IsWindowVisible(hwnd).as_bool() && pid_matches_window(hwnd, state.pid) {
            let _ = PostMessageW(
                hwnd,
                WM_CLOSE,
                windows::Win32::Foundation::WPARAM(0),
                windows::Win32::Foundation::LPARAM(0),
            );
            state.sent = true;
        }
        BOOL(1)
    }
    let mut c = Collect { pid, sent: false };
    let _ = unsafe { EnumWindows(Some(cb), LPARAM(&mut c as *mut _ as isize)) };
    c.sent
}

pub fn has_enabled_popup(hwnd: HWND) -> bool {
    if !is_valid_window(hwnd) {
        return false;
    }
    match unsafe { GetWindow(hwnd, GW_ENABLEDPOPUP) } {
        Ok(popup) => !popup.0.is_null() && popup != hwnd && unsafe { IsWindowVisible(popup).as_bool() },
        Err(_) => false,
    }
}

pub fn window_at_screen_point(pt: POINT) -> Option<(u32, u64)> {
    let hwnd = unsafe { windows::Win32::UI::WindowsAndMessaging::WindowFromPoint(pt) };
    if hwnd.0.is_null() {
        return None;
    }
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let target = if root.0.is_null() { hwnd } else { root };
    let pid = resolve_effective_pid(target).or_else(|| window_pid(target))?;
    Some((pid, hwnd_to_u64(target)))
}
