use std::collections::VecDeque;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows::core::VARIANT;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTreeWalker,
    UIA_AutomationIdPropertyId, UIA_ButtonControlTypeId, UIA_ComboBoxControlTypeId,
    UIA_ControlTypePropertyId, UIA_CustomControlTypeId, UIA_DataItemControlTypeId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_GroupControlTypeId,
    UIA_HelpTextPropertyId, UIA_IsPasswordPropertyId, UIA_MenuBarControlTypeId,
    UIA_MenuItemControlTypeId, UIA_NamePropertyId, UIA_NativeWindowHandlePropertyId,
    UIA_PaneControlTypeId, UIA_ProcessIdPropertyId, UIA_SelectionItemIsSelectedPropertyId,
    UIA_TabItemControlTypeId, UIA_TableControlTypeId, UIA_TextControlTypeId,
    UIA_TitleBarControlTypeId, UIA_ValueValuePropertyId, UIA_WindowControlTypeId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetGUIThreadInfo, GetWindowLongPtrW, SendMessageTimeoutW, GA_ROOT, GUITHREADINFO,
    GWL_STYLE, SMTO_ABORTIFHUNG,
};

use crate::win32::{
    has_enabled_popup, hwnd_from_u64, hwnd_to_u64, is_valid_window, pid_matches_window,
    window_bounds, window_class, window_tid_pid, window_title,
};

const ES_PASSWORD: u32 = 0x0020;
const EM_GETPASSWORDCHAR: u32 = 0x00D2;
const UIA_TIMEOUT: Duration = Duration::from_millis(800);

enum UiaJob {
    Focus {
        pid: u32,
        window_id: u64,
        reply: mpsc::Sender<Value>,
    },
    WindowState {
        pid: u32,
        window_id: u64,
        inspect: bool,
        skip_table_cells: bool,
        reply: mpsc::Sender<Value>,
    },
    CellAt {
        pid: u32,
        window_id: u64,
        x: f64,
        y: f64,
        reply: mpsc::Sender<Value>,
    },
}

#[derive(Clone)]
pub struct UiaWorker {
    tx: mpsc::Sender<UiaJob>,
}

impl UiaWorker {
    pub fn spawn() -> Self {
        let (tx, rx) = mpsc::channel::<UiaJob>();
        thread::Builder::new()
            .name("vixi-uia".into())
            .spawn(move || uia_loop(rx))
            .expect("spawn uia worker");
        Self { tx }
    }

    pub fn focus(&self, pid: u32, window_id: u64) -> Value {
        let (reply, rx) = mpsc::channel();
        if self
            .tx
            .send(UiaJob::Focus {
                pid,
                window_id,
                reply,
            })
            .is_err()
        {
            return json!({});
        }
        rx.recv_timeout(UIA_TIMEOUT).unwrap_or_else(|_| json!({}))
    }

    pub fn window_state(
        &self,
        pid: u32,
        window_id: u64,
        inspect: bool,
        skip_table_cells: bool,
    ) -> Value {
        let (reply, rx) = mpsc::channel();
        if self
            .tx
            .send(UiaJob::WindowState {
                pid,
                window_id,
                inspect,
                skip_table_cells,
                reply,
            })
            .is_err()
        {
            return json!({ "blank": false, "complete": false, "documentKnown": false });
        }
        rx.recv_timeout(UIA_TIMEOUT).unwrap_or_else(
            |_| json!({ "blank": false, "complete": false, "documentKnown": false }),
        )
    }

    pub fn cell_at(&self, pid: u32, window_id: u64, x: f64, y: f64) -> Value {
        let (reply, rx) = mpsc::channel();
        if self
            .tx
            .send(UiaJob::CellAt {
                pid,
                window_id,
                x,
                y,
                reply,
            })
            .is_err()
        {
            return json!({});
        }
        rx.recv_timeout(UIA_TIMEOUT).unwrap_or_else(|_| json!({}))
    }
}

fn uia_loop(rx: mpsc::Receiver<UiaJob>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let uia: Option<IUIAutomation> =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok() };
    while let Ok(job) = rx.recv() {
        let Some(ref uia) = uia else {
            match job {
                UiaJob::Focus { reply, .. } => {
                    let _ = reply.send(json!({}));
                }
                UiaJob::WindowState { reply, .. } => {
                    let _ = reply
                        .send(json!({ "blank": false, "complete": false, "documentKnown": false }));
                }
                UiaJob::CellAt { reply, .. } => {
                    let _ = reply.send(json!({}));
                }
            }
            continue;
        };
        match job {
            UiaJob::Focus {
                pid,
                window_id,
                reply,
            } => {
                let _ = reply.send(probe_focus(uia, pid, window_id));
            }
            UiaJob::WindowState {
                pid,
                window_id,
                inspect,
                skip_table_cells,
                reply,
            } => {
                let _ = reply.send(probe_window_state(
                    uia,
                    pid,
                    window_id,
                    inspect,
                    skip_table_cells,
                ));
            }
            UiaJob::CellAt {
                pid,
                window_id,
                x,
                y,
                reply,
            } => {
                let _ = reply.send(probe_cell_at(uia, pid, window_id, x, y));
            }
        }
    }
}

fn var_to_string(v: &VARIANT) -> Option<String> {
    let s = v.to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn prop_string(
    el: &IUIAutomationElement,
    id: windows::Win32::UI::Accessibility::UIA_PROPERTY_ID,
) -> Option<String> {
    let v = unsafe { el.GetCurrentPropertyValueEx(id, true) }.ok()?;
    // VT_UNKNOWN means NotSupported when ignoreDefaultValue = true.
    let vt = unsafe { v.as_raw().Anonymous.Anonymous.vt };
    if vt == 8
    /* VT_BSTR */
    {
        var_to_string(&v)
    } else {
        None
    }
}

fn prop_bool_ex(
    el: &IUIAutomationElement,
    id: windows::Win32::UI::Accessibility::UIA_PROPERTY_ID,
) -> Option<bool> {
    let v = unsafe { el.GetCurrentPropertyValueEx(id, true) }.ok()?;
    let vt = unsafe { v.as_raw().Anonymous.Anonymous.vt };
    if vt == 11
    /* VT_BOOL */
    {
        let raw = unsafe { v.as_raw().Anonymous.Anonymous.Anonymous.boolVal };
        Some(raw != 0)
    } else {
        None
    }
}

fn prop_i32(
    el: &IUIAutomationElement,
    id: windows::Win32::UI::Accessibility::UIA_PROPERTY_ID,
) -> Option<i32> {
    let v = unsafe { el.GetCurrentPropertyValueEx(id, true) }.ok()?;
    let vt = unsafe { v.as_raw().Anonymous.Anonymous.vt };
    if vt == 3
    /* VT_I4 */
    {
        Some(unsafe { v.as_raw().Anonymous.Anonymous.Anonymous.lVal })
    } else {
        None
    }
}

fn element_bounds(el: &IUIAutomationElement) -> Option<RECT> {
    let r = unsafe { el.CurrentBoundingRectangle() }.ok()?;
    if r.right > r.left && r.bottom > r.top {
        Some(r)
    } else {
        None
    }
}

fn is_named_as_secret(names: &[Option<String>]) -> bool {
    for raw in names.iter().flatten() {
        let lower = raw.to_lowercase().replace(['_', '-'], " ");
        for word in [
            "password",
            "passcode",
            "passphrase",
            "pin",
            "mot de passe",
            "passwort",
            "contraseña",
            "contrasena",
            "senha",
            "パスワード",
            "密码",
            "비밀번호",
        ] {
            if contains_word(&lower, word) {
                return true;
            }
        }
    }
    false
}

fn contains_word(haystack: &str, needle: &str) -> bool {
    if !needle.is_ascii() {
        return haystack.contains(needle);
    }
    let bytes = haystack.as_bytes();
    let mut from = 0;
    while let Some(pos) = haystack[from..].find(needle) {
        let start = from + pos;
        let end = start + needle.len();
        let left_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let right_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

fn is_cell_address(s: &str) -> bool {
    let trimmed = s.trim();
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_uppercase() {
        i += 1;
    }
    if i == 0 || i > 3 || i == bytes.len() {
        return false;
    }
    let digits = &bytes[i..];
    if digits.len() > 7 || digits[0] < b'1' || digits[0] > b'9' {
        return false;
    }
    digits.iter().all(|b| b.is_ascii_digit())
}

fn hwnd_has_password_style(hwnd: HWND) -> bool {
    if !is_valid_window(hwnd) {
        return false;
    }
    let style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } as u32;
    if (style & ES_PASSWORD) != 0 {
        return true;
    }
    let mut res: usize = 0;
    let ok = unsafe {
        SendMessageTimeoutW(
            hwnd,
            EM_GETPASSWORDCHAR,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            100,
            Some(&mut res),
        )
    };
    ok.0 != 0 && res != 0
}

fn owning_root_hwnd(uia: &IUIAutomation, el: &IUIAutomationElement) -> Option<HWND> {
    if let Some(h) = prop_i32(el, UIA_NativeWindowHandlePropertyId) {
        if h != 0 {
            let raw = HWND(h as isize as *mut _);
            let root = unsafe { GetAncestor(raw, GA_ROOT) };
            return Some(if root.0.is_null() { raw } else { root });
        }
    }
    let walker: IUIAutomationTreeWalker = unsafe { uia.RawViewWalker() }.ok()?;
    let mut cur = el.clone();
    for _ in 0..32 {
        let parent = match unsafe { walker.GetParentElement(&cur) } {
            Ok(p) => p,
            Err(_) => break,
        };
        if let Some(h) = prop_i32(&parent, UIA_NativeWindowHandlePropertyId) {
            if h != 0 {
                let raw = HWND(h as isize as *mut _);
                let root = unsafe { GetAncestor(raw, GA_ROOT) };
                return Some(if root.0.is_null() { raw } else { root });
            }
        }
        cur = parent;
    }
    None
}

fn probe_focus(uia: &IUIAutomation, pid: u32, window_id: u64) -> Value {
    let target_hwnd = hwnd_from_u64(window_id);
    let target_bounds = window_bounds(target_hwnd);

    // 1. Check Win32 GUIThreadInfo for the target window's thread (detects focused HWND even when backgrounded).
    let mut gui_focus_hwnd = HWND::default();
    if let Some((tid, _)) = window_tid_pid(target_hwnd) {
        let mut gti = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetGUIThreadInfo(tid, &mut gti).is_ok() } {
            gui_focus_hwnd = gti.hwndFocus;
        }
    }

    // 2. Check UIA GetFocusedElement (global active focus).
    let focused = unsafe { uia.GetFocusedElement() }.ok();
    let Some(el) = focused else {
        if !gui_focus_hwnd.0.is_null() && hwnd_has_password_style(gui_focus_hwnd) {
            return json!({ "password": true, "here": true });
        }
        return json!({ "nowhere": true });
    };

    let focus_pid = prop_i32(&el, UIA_ProcessIdPropertyId).map(|p| p as u32);
    let root_hwnd = owning_root_hwnd(uia, &el);
    let is_target_app = focus_pid == Some(pid)
        || root_hwnd
            .map(|h| pid_matches_window(h, pid))
            .unwrap_or(false);

    if !is_target_app {
        // Global focus is in another app (typical when Vixi works in the background!).
        // Inspect the target thread's own hwndFocus via GetGUIThreadInfo + ElementFromHandle
        // so native Win32/WinForms/child-HWND controls still report focus & password state
        // accurately without stealing focus. Windowless/vague HWNDs fail closed ({}).
        if !gui_focus_hwnd.0.is_null() {
            if hwnd_has_password_style(gui_focus_hwnd) {
                return json!({ "password": true });
            }
            let gui_root = unsafe { GetAncestor(gui_focus_hwnd, GA_ROOT) };
            let effective_root = if gui_root.0.is_null() {
                gui_focus_hwnd
            } else {
                gui_root
            };
            if effective_root == target_hwnd && gui_focus_hwnd != target_hwnd {
                if let Ok(bg_el) = unsafe { uia.ElementFromHandle(gui_focus_hwnd) } {
                    return inspect_focus_element(
                        &bg_el,
                        Some(effective_root),
                        gui_focus_hwnd,
                        window_id,
                        target_bounds,
                    );
                }
            }
        }
        return json!({});
    }

    inspect_focus_element(&el, root_hwnd, gui_focus_hwnd, window_id, target_bounds)
}

fn inspect_focus_element(
    el: &IUIAutomationElement,
    root_hwnd: Option<HWND>,
    gui_focus_hwnd: HWND,
    window_id: u64,
    target_bounds: Option<crate::win32::WinRect>,
) -> Value {
    let ctrl_type = prop_i32(el, UIA_ControlTypePropertyId).unwrap_or(0);
    let is_pw_prop = prop_bool_ex(el, UIA_IsPasswordPropertyId);
    let name = prop_string(el, UIA_NamePropertyId);
    let auto_id = prop_string(el, UIA_AutomationIdPropertyId);
    let help = prop_string(el, UIA_HelpTextPropertyId);
    let is_text_like = ctrl_type == UIA_EditControlTypeId.0
        || ctrl_type == UIA_DocumentControlTypeId.0
        || ctrl_type == UIA_ComboBoxControlTypeId.0;

    let mut is_password = is_pw_prop == Some(true)
        || (!gui_focus_hwnd.0.is_null() && hwnd_has_password_style(gui_focus_hwnd))
        || (is_text_like && is_named_as_secret(&[name.clone(), auto_id.clone(), help.clone()]));

    // Also check native handle of focused element directly for ES_PASSWORD.
    if !is_password {
        if let Some(h) = prop_i32(el, UIA_NativeWindowHandlePropertyId) {
            if h != 0 && hwnd_has_password_style(HWND(h as isize as *mut _)) {
                is_password = true;
            }
        }
    }

    if is_password {
        return json!({ "password": true });
    }

    // Fail closed (omit `password`) if control type is vague (Window/Pane/Group/Custom) or IsPassword unsupported on Edit.
    let vague = ctrl_type == 0
        || ctrl_type == UIA_WindowControlTypeId.0
        || ctrl_type == UIA_PaneControlTypeId.0
        || ctrl_type == UIA_GroupControlTypeId.0
        || ctrl_type == UIA_CustomControlTypeId.0;

    let in_file_dialog = root_hwnd
        .map(|h| {
            if window_class(h) != "#32770" {
                return false;
            }
            let t = window_title(h).to_lowercase();
            t.contains("open") || t.contains("save") || t.contains("export") || t.contains("browse")
        })
        .unwrap_or(false);
    let here = root_hwnd
        .map(|h| hwnd_to_u64(h) == window_id)
        .unwrap_or(false);

    if vague || !here || (ctrl_type == UIA_EditControlTypeId.0 && is_pw_prop.is_none()) {
        return json!({
            "fileDialog": in_file_dialog,
        });
    }

    let is_cell = (ctrl_type == UIA_DataItemControlTypeId.0
        || ctrl_type == UIA_EditControlTypeId.0)
        && name.as_deref().map(is_cell_address).unwrap_or(false);

    let mut out = json!({
        "password": false,
        "here": true,
        "cell": is_cell,
        "fileDialog": in_file_dialog,
    });
    if let (Some(fb), Some(wb)) = (element_bounds(el), target_bounds) {
        out["frame"] = json!([
            (fb.left - wb.x) as f64,
            (fb.top - wb.y) as f64,
            (fb.right - fb.left) as f64,
            (fb.bottom - fb.top) as f64,
        ]);
    }
    out
}

fn role_name_for_privacy(ctrl_type: i32) -> Option<&'static str> {
    if ctrl_type == UIA_TabItemControlTypeId.0 {
        Some("TabItem")
    } else if ctrl_type == UIA_EditControlTypeId.0 {
        Some("Edit")
    } else if ctrl_type == UIA_DocumentControlTypeId.0 {
        Some("Document")
    } else if ctrl_type == UIA_ComboBoxControlTypeId.0 {
        Some("ComboBox")
    } else if ctrl_type == UIA_ButtonControlTypeId.0 {
        Some("Button")
    } else if ctrl_type == UIA_MenuItemControlTypeId.0 {
        Some("MenuItem")
    } else {
        None
    }
}

fn probe_window_state(
    uia: &IUIAutomation,
    pid: u32,
    window_id: u64,
    inspect: bool,
    skip_table_cells: bool,
) -> Value {
    let hwnd = hwnd_from_u64(window_id);
    if !is_valid_window(hwnd) || !pid_matches_window(hwnd, pid) {
        return json!({ "blank": false, "complete": false, "documentKnown": false });
    }
    let cg_title = window_title(hwnd);
    if has_enabled_popup(hwnd) {
        // Owned modal dialog open -> force full driver read, never fast-path.
        return json!({
            "blank": false,
            "complete": false,
            "documentKnown": false,
            "cgTitle": cg_title,
        });
    }
    let root = match unsafe { uia.ElementFromHandle(hwnd) } {
        Ok(el) => el,
        Err(_) => {
            return json!({
                "blank": false,
                "complete": false,
                "documentKnown": false,
                "cgTitle": cg_title,
            });
        }
    };
    let ax_title = prop_string(&root, UIA_NamePropertyId);
    let walker = match unsafe { uia.ControlViewWalker() } {
        Ok(w) => w,
        Err(_) => {
            return json!({
                "blank": false,
                "complete": false,
                "documentKnown": false,
                "cgTitle": cg_title,
                "axTitle": ax_title,
            });
        }
    };

    // Collect direct children of the root window (fail closed if truncated past 24).
    let mut direct: Vec<IUIAutomationElement> = Vec::new();
    let mut direct_truncated = false;
    let mut child = unsafe { walker.GetFirstChildElement(&root) }.ok();
    while let Some(c) = child {
        direct.push(c.clone());
        if direct.len() > 24 {
            direct_truncated = true;
            break;
        }
        child = unsafe { walker.GetNextSiblingElement(&c) }.ok();
    }

    // Check fast blank-window proof (only TitleBar / empty Pane / chrome).
    // Note: documentKnown is always false on Windows UIA since Win32 HWND does not expose AXDocument URL.
    if !direct_truncated && direct.len() <= 16 {
        let mut is_blank = true;
        for c in &direct {
            let ct = prop_i32(c, UIA_ControlTypePropertyId).unwrap_or(0);
            if ct == UIA_TitleBarControlTypeId.0 {
                continue;
            }
            if ct == UIA_PaneControlTypeId.0
                || ct == UIA_CustomControlTypeId.0
                || ct == UIA_GroupControlTypeId.0
            {
                // Only blank if it has no control-view children and no telling label beyond window title.
                let has_grand = unsafe { walker.GetFirstChildElement(c) }.is_ok();
                let cname = prop_string(c, UIA_NamePropertyId).unwrap_or_default();
                if has_grand
                    || (!cname.is_empty() && cname != cg_title && Some(&cname) != ax_title.as_ref())
                {
                    is_blank = false;
                    break;
                }
                continue;
            }
            if ct == UIA_TextControlTypeId.0 {
                let cname = prop_string(c, UIA_NamePropertyId).unwrap_or_default();
                if !cname.is_empty() && cname != cg_title && Some(&cname) != ax_title.as_ref() {
                    is_blank = false;
                    break;
                }
                continue;
            }
            is_blank = false;
            break;
        }
        if is_blank {
            return json!({
                "blank": true,
                "complete": true,
                "documentKnown": false,
                "cgTitle": cg_title,
                "axTitle": ax_title,
            });
        }
    }

    if !inspect {
        return json!({
            "blank": false,
            "complete": false,
            "documentKnown": false,
            "cgTitle": cg_title,
            "axTitle": ax_title,
        });
    }

    // Bounded BFS (<= 256 nodes, <= 60ms) collecting privacy-relevant controls for TypeScript privateIn().
    let deadline = Instant::now() + Duration::from_millis(60);
    let mut queue: VecDeque<IUIAutomationElement> = direct.into_iter().collect();
    let mut visited = 0usize;
    let mut elements: Vec<Value> = Vec::new();
    let mut complete = !direct_truncated;

    while let Some(node) = queue.pop_front() {
        if visited >= 256 || Instant::now() >= deadline {
            complete = false;
            break;
        }
        visited += 1;
        let ct = prop_i32(&node, UIA_ControlTypePropertyId).unwrap_or(0);
        if ct == UIA_TitleBarControlTypeId.0 || ct == UIA_MenuBarControlTypeId.0 {
            continue;
        }
        if skip_table_cells && ct == UIA_TableControlTypeId.0 {
            continue;
        }
        if let Some(role) = role_name_for_privacy(ct) {
            let label = prop_string(&node, UIA_NamePropertyId);
            let mut val = prop_string(&node, UIA_ValueValuePropertyId);
            if let Some(ref s) = val {
                if (ct == UIA_DocumentControlTypeId.0 || ct == UIA_EditControlTypeId.0)
                    && s.len() > 256
                {
                    let truncated: String = s.chars().take(256).collect();
                    val = Some(format!("{truncated}…"));
                }
            }
            let selected = prop_bool_ex(&node, UIA_SelectionItemIsSelectedPropertyId);
            let mut entry = serde_json::Map::new();
            entry.insert("role".into(), json!(role));
            if let Some(l) = label {
                entry.insert("label".into(), json!(l));
            }
            if let Some(v) = val {
                entry.insert("value".into(), json!(v));
            }
            if let Some(sel) = selected {
                entry.insert("selected".into(), json!(sel));
            }
            elements.push(Value::Object(entry));
        }

        let mut kid = unsafe { walker.GetFirstChildElement(&node) }.ok();
        while let Some(k) = kid {
            if queue.len() > 512 {
                complete = false;
                break;
            }
            queue.push_back(k.clone());
            kid = unsafe { walker.GetNextSiblingElement(&k) }.ok();
        }
    }

    json!({
        "blank": false,
        "complete": complete,
        "documentKnown": false,
        "cgTitle": cg_title,
        "axTitle": ax_title,
        "elements": elements,
    })
}

fn probe_cell_at(uia: &IUIAutomation, pid: u32, window_id: u64, x: f64, y: f64) -> Value {
    let hwnd = hwnd_from_u64(window_id);
    let Some(bounds) = window_bounds(hwnd) else {
        return json!({});
    };
    let pt = POINT {
        x: bounds.x + x.round() as i32,
        y: bounds.y + y.round() as i32,
    };
    let el = match unsafe { uia.ElementFromPoint(pt) } {
        Ok(e) => e,
        Err(_) => return json!({}),
    };
    if owning_root_hwnd(uia, &el).map(hwnd_to_u64) != Some(window_id) {
        return json!({});
    }
    if prop_i32(&el, UIA_ProcessIdPropertyId).map(|p| p as u32) != Some(pid) {
        return json!({});
    }
    if let Some(name) = prop_string(&el, UIA_NamePropertyId) {
        if is_cell_address(&name) {
            return json!({ "cell": name.trim() });
        }
    }
    json!({})
}
