//! The helper and overlay must agree on whether the desktop is unlocked.
use std::mem::size_of;
use windows::core::PWSTR;
use windows::Win32::System::RemoteDesktop::{
    WTSActive, WTSConnectState, WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx,
    WTSINFOEXW, WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
};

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
        let nul = name_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(name_buf.len());
        let desk_name = String::from_utf16_lossy(&name_buf[..nul]);
        !desk_name.eq_ignore_ascii_case("Default")
    }
}
