"""Persistent native Linux helper for Vixi Computer Use over private stdio NDJSON.

Provides fast, non-spawning desktop state, AT-SPI2 focus/privacy/password probes,
X11 stacking/coverAt checks, idle/frontmost telemetry, and fail-closed lock detection
without stealing the user's cursor or keyboard.
"""
import ctypes
import json
import os
import re
import signal
import subprocess
import sys
import time

try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    HAS_ATSPI = True
except Exception:
    Atspi = None
    HAS_ATSPI = False


SECRET_WORDS = (
    "password", "passcode", "passphrase", "pin",
    "mot de passe", "passwort", "contraseña", "contrasena", "senha",
    "パスワード", "密码", "비밀번호",
)


def _is_named_secret(*names):
    for raw in names:
        if not raw:
            continue
        low = str(raw).lower().replace("_", " ").replace("-", " ")
        for w in SECRET_WORDS:
            if w.isascii():
                if re.search(rf"(?<![a-z0-9]){re.escape(w)}(?![a-z0-9])", low):
                    return True
            elif w in low:
                return True
    return False


# --- Lightweight X11 ctypes client (zero extra packages required) ---
class _X11:
    def __init__(self):
        self.lib = None
        self.xss = None
        self.dpy = None
        if not os.environ.get("DISPLAY"):
            return
        try:
            self.lib = ctypes.CDLL("libX11.so.6")
            self.lib.XOpenDisplay.argtypes = [ctypes.c_char_p]
            self.lib.XOpenDisplay.restype = ctypes.c_void_p
            self.lib.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
            self.lib.XDefaultRootWindow.restype = ctypes.c_ulong
            self.lib.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
            self.lib.XInternAtom.restype = ctypes.c_ulong
            self.lib.XGetWindowProperty.argtypes = [
                ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong,
                ctypes.c_long, ctypes.c_long, ctypes.c_int, ctypes.c_ulong,
                ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),
                ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
                ctypes.POINTER(ctypes.c_void_p),
            ]
            self.lib.XGetWindowProperty.restype = ctypes.c_int
            self.lib.XFree.argtypes = [ctypes.c_void_p]
            self.lib.XTranslateCoordinates.argtypes = [
                ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong,
                ctypes.c_int, ctypes.c_int,
                ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
                ctypes.POINTER(ctypes.c_ulong),
            ]
            self.lib.XTranslateCoordinates.restype = ctypes.c_int
            self.lib.XGetGeometry.argtypes = [
                ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
                ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint),
                ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint),
            ]
            self.lib.XGetGeometry.restype = ctypes.c_int
            self.dpy = self.lib.XOpenDisplay(None)
            if self.dpy:
                self.root = self.lib.XDefaultRootWindow(self.dpy)
                self.a_active = self.lib.XInternAtom(self.dpy, b"_NET_ACTIVE_WINDOW", 0)
                self.a_stack = self.lib.XInternAtom(self.dpy, b"_NET_CLIENT_LIST_STACKING", 0)
                self.a_pid = self.lib.XInternAtom(self.dpy, b"_NET_WM_PID", 0)
                self.a_name = self.lib.XInternAtom(self.dpy, b"_NET_WM_NAME", 0)
                self.a_state = self.lib.XInternAtom(self.dpy, b"_NET_WM_STATE", 0)
                self.a_hidden = self.lib.XInternAtom(self.dpy, b"_NET_WM_STATE_HIDDEN", 0)
        except Exception:
            self.dpy = None

        try:
            self.xss = ctypes.CDLL("libXss.so.1")
            class XScreenSaverInfo(ctypes.Structure):
                _fields_ = [
                    ("window", ctypes.c_ulong),
                    ("state", ctypes.c_int),
                    ("kind", ctypes.c_int),
                    ("til_or_since", ctypes.c_ulong),
                    ("idle", ctypes.c_ulong),
                    ("event_mask", ctypes.c_ulong),
                ]
            self._XssInfo = XScreenSaverInfo
            self.xss.XScreenSaverAllocInfo.restype = ctypes.POINTER(XScreenSaverInfo)
            self.xss.XScreenSaverQueryInfo.argtypes = [
                ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XScreenSaverInfo)
            ]
            self.xss.XScreenSaverQueryInfo.restype = ctypes.c_int
        except Exception:
            self.xss = None

    def _get_ulongs(self, win, atom):
        if not self.dpy:
            return []
        actual_type = ctypes.c_ulong()
        actual_fmt = ctypes.c_int()
        nitems = ctypes.c_ulong()
        bytes_after = ctypes.c_ulong()
        prop = ctypes.c_void_p()
        rc = self.lib.XGetWindowProperty(
            self.dpy, win, atom, 0, 4096, 0, 0,
            ctypes.byref(actual_type), ctypes.byref(actual_fmt),
            ctypes.byref(nitems), ctypes.byref(bytes_after), ctypes.byref(prop),
        )
        if rc != 0 or not prop.value or actual_fmt.value != 32:
            if prop.value:
                self.lib.XFree(prop)
            return []
        try:
            arr = (ctypes.c_ulong * nitems.value).from_address(prop.value)
            return [int(arr[i]) for i in range(nitems.value)]
        finally:
            self.lib.XFree(prop)

    def _get_utf8(self, win, atom):
        if not self.dpy:
            return ""
        actual_type = ctypes.c_ulong()
        actual_fmt = ctypes.c_int()
        nitems = ctypes.c_ulong()
        bytes_after = ctypes.c_ulong()
        prop = ctypes.c_void_p()
        rc = self.lib.XGetWindowProperty(
            self.dpy, win, atom, 0, 1024, 0, 0,
            ctypes.byref(actual_type), ctypes.byref(actual_fmt),
            ctypes.byref(nitems), ctypes.byref(bytes_after), ctypes.byref(prop),
        )
        if rc != 0 or not prop.value or actual_fmt.value != 8:
            if prop.value:
                self.lib.XFree(prop)
            return ""
        try:
            return ctypes.string_at(prop.value, nitems.value).decode("utf-8", errors="replace")
        finally:
            self.lib.XFree(prop)

    def window_pid(self, win):
        vals = self._get_ulongs(win, self.a_pid)
        return vals[0] if vals else None

    def window_title(self, win):
        return self._get_utf8(win, self.a_name)

    def window_hidden(self, win):
        return self.a_hidden in self._get_ulongs(win, self.a_state)

    def window_rect(self, win):
        if not self.dpy:
            return None
        root = ctypes.c_ulong()
        x, y = ctypes.c_int(), ctypes.c_int()
        w, h, bw, depth = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
        if not self.lib.XGetGeometry(
            self.dpy, win, ctypes.byref(root), ctypes.byref(x), ctypes.byref(y),
            ctypes.byref(w), ctypes.byref(h), ctypes.byref(bw), ctypes.byref(depth),
        ):
            return None
        rx, ry = ctypes.c_int(), ctypes.c_int()
        child = ctypes.c_ulong()
        if not self.lib.XTranslateCoordinates(
            self.dpy, win, self.root, 0, 0, ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(child)
        ):
            return None
        return (rx.value, ry.value, int(w.value), int(h.value))

    def frontmost(self):
        vals = self._get_ulongs(self.root, self.a_active)
        if not vals or vals[0] == 0:
            return None
        wid = vals[0]
        pid = self.window_pid(wid)
        return {"windowId": wid, **({"pid": pid} if pid else {})}

    def idle_ms(self):
        if self.dpy and self.xss:
            info = self.xss.XScreenSaverAllocInfo()
            if info:
                try:
                    if self.xss.XScreenSaverQueryInfo(self.dpy, self.root, info):
                        return int(info.contents.idle)
                finally:
                    self.lib.XFree(info)
        # Wayland GNOME fallback via Mutter IdleMonitor
        try:
            out = subprocess.check_output(
                [
                    "gdbus", "call", "--session",
                    "--dest", "org.gnome.Mutter.IdleMonitor",
                    "--object-path", "/org/gnome/Mutter/IdleMonitor/Core",
                    "--method", "org.gnome.Mutter.IdleMonitor.GetIdletime",
                ],
                timeout=0.5, text=True, stderr=subprocess.DEVNULL,
            )
            m = re.search(r"uint64\s+(\d+)", out)
            if m:
                return int(m.group(1))
        except Exception:
            pass
        return 0

    def stacking(self):
        return self._get_ulongs(self.root, self.a_stack)

    def cover_at(self, wid, pid, at_x, at_y, ignore_pid=None, any_above=False):
        if not self.dpy:
            return False
        rect = self.window_rect(wid)
        if not rect:
            return False
        sx = rect[0] + int(round(at_x))
        sy = rect[1] + int(round(at_y))
        stack = self.stacking()
        if wid not in stack:
            return False
        idx = stack.index(wid)
        for above in stack[idx + 1:]:
            if self.window_hidden(above):
                continue
            apid = self.window_pid(above)
            if ignore_pid is not None and apid == ignore_pid:
                continue
            if not any_above and apid is not None and apid != pid:
                continue
            ar = self.window_rect(above)
            if ar and ar[0] <= sx < ar[0] + ar[2] and ar[1] <= sy < ar[1] + ar[3]:
                return False
        return True

    def screen_apps(self):
        if not self.dpy:
            return []
        seen = {}
        for wid in reversed(self.stacking()):
            if self.window_hidden(wid):
                continue
            pid = self.window_pid(wid)
            if not pid or pid in seen:
                continue
            name = ""
            try:
                with open(f"/proc/{pid}/comm", "r", encoding="utf-8", errors="replace") as f:
                    name = f.read().strip()
            except Exception:
                name = self.window_title(wid) or str(pid)
            seen[pid] = {"id": name, "name": name}
        return list(seen.values())


X11 = _X11()


def is_desktop_locked():
    """Fail-closed lock check via loginctl + screensaver."""
    try:
        uid = str(os.getuid())
        sid = subprocess.check_output(
            ["/usr/bin/loginctl", "show-user", uid, "-p", "Display", "--value"],
            timeout=1.2, text=True, stderr=subprocess.DEVNULL,
        ).strip()
        if not re.match(r"^[a-zA-Z0-9]+$", sid):
            return True
        info = subprocess.check_output(
            ["/usr/bin/loginctl", "show-session", sid, "-p", "LockedHint", "-p", "Active", "-p", "Type"],
            timeout=1.2, text=True, stderr=subprocess.DEVNULL,
        )
        props = set(info.strip().splitlines())
        if "LockedHint=no" not in props or "Active=yes" not in props:
            return True
        if "Type=x11" not in props and "Type=wayland" not in props:
            return True
        return False
    except Exception:
        return True


def _atspi_children(node, limit=2000):
    """Return list of children, or None on AT-SPI error/overflow so callers fail closed."""
    try:
        count = node.get_child_count()
    except Exception:
        return None
    if not (0 <= count <= limit):
        return None
    out = []
    for i in range(count):
        try:
            c = node.get_child_at_index(i)
            if c is None:
                return None
            out.append(c)
        except Exception:
            return None
    return out


def _find_app_window(pid, window_id):
    """Find the AT-SPI app and specific window for (pid, window_id) without stalling on hung apps."""
    if not HAS_ATSPI:
        return None, None
    try:
        desktop = Atspi.get_desktop(0)
    except Exception:
        return None, None
    title_hint = X11.window_title(window_id) if window_id else ""
    matches = []
    count = desktop.get_child_count()
    for i in range(min(count, 256)):
        try:
            app = desktop.get_child_at_index(i)
            if app is None:
                continue
            if app.get_process_id() == pid and app.get_child_count() > 0:
                matches.append(app)
        except Exception:
            continue
    if not matches:
        return None, None
    for app in matches:
        wins = _atspi_children(app, 64)
        if wins is None:
            continue
        if len(wins) == 1 and len(matches) == 1:
            return app, wins[0]
        if title_hint:
            exact = [w for w in wins if (w.get_name() or "") == title_hint]
            if len(exact) == 1:
                return app, exact[0]
    return matches[0], None


def probe_focus(pid, window_id):
    app, win = _find_app_window(pid, window_id)
    if app is None or win is None:
        return {}
    qt = (app.get_toolkit_name() or "") == "Qt"
    pending = [win]
    deadline = time.monotonic() + 0.12
    visited = 0
    while pending and visited < 512 and time.monotonic() < deadline:
        node = pending.pop()
        visited += 1
        try:
            role = node.get_role()
            state = node.get_state_set()
        except Exception:
            continue
        if role == Atspi.Role.PASSWORD_TEXT and state.contains(Atspi.StateType.FOCUSED):
            return {"password": True, "here": True}
        if state.contains(Atspi.StateType.FOCUSED):
            name = node.get_name() or ""
            if role in (Atspi.Role.TEXT, Atspi.Role.ENTRY):
                if _is_named_secret(name):
                    return {"password": True, "here": True}
                writable = state.contains(Atspi.StateType.EDITABLE) and not state.contains(Atspi.StateType.READ_ONLY)
                ambiguous_gtk = (
                    not qt
                    and writable
                    and role == Atspi.Role.TEXT
                    and not state.contains(Atspi.StateType.MULTI_LINE)
                    and not state.contains(Atspi.StateType.SINGLE_LINE)
                )
                if ambiguous_gtk:
                    return {}
                return {"password": False, "here": True, "cell": role == Atspi.Role.TABLE_CELL}
            if role == Atspi.Role.TABLE_CELL:
                return {"password": False, "here": True, "cell": True}
            # Vague container focused -> fail closed
            return {}
        kids = _atspi_children(node, 128)
        if kids:
            pending.extend(kids)
    return {}


def probe_window_state(pid, window_id, inspect=False, skip_table_cells=False):
    cg_title = X11.window_title(window_id) if window_id else ""
    app, win = _find_app_window(pid, window_id)
    if app is None or win is None:
        return {"blank": False, "complete": False, "documentKnown": False, "cgTitle": cg_title}
    ax_title = win.get_name() or ""
    direct = _atspi_children(win, 32)
    if direct is None:
        return {
            "blank": False,
            "complete": False,
            "documentKnown": False,
            "cgTitle": cg_title,
            "axTitle": ax_title,
        }
    if not inspect:
        is_blank = len(direct) == 0
        return {
            "blank": is_blank,
            "complete": is_blank,
            "documentKnown": False,
            "cgTitle": cg_title,
            "axTitle": ax_title,
        }
    deadline = time.monotonic() + 0.06
    queue = list(direct)
    visited = 0
    elements = []
    complete = True
    role_map = {
        Atspi.Role.PAGE_TAB: "TabItem",
        Atspi.Role.TEXT: "Edit",
        Atspi.Role.ENTRY: "Edit",
        Atspi.Role.DOCUMENT_WEB: "Document",
        Atspi.Role.DOCUMENT_TEXT: "Document",
        Atspi.Role.COMBO_BOX: "ComboBox",
        Atspi.Role.PUSH_BUTTON: "Button",
        Atspi.Role.MENU_ITEM: "MenuItem",
    }
    while queue:
        if visited >= 256 or time.monotonic() >= deadline:
            complete = False
            break
        node = queue.pop(0)
        visited += 1
        try:
            role = node.get_role()
        except Exception:
            complete = False
            continue
        if skip_table_cells and role == Atspi.Role.TABLE:
            continue
        rname = role_map.get(role)
        if rname:
            entry = {"role": rname}
            try:
                lbl = node.get_name()
                if lbl:
                    entry["label"] = lbl
            except Exception:
                pass
            if role in (Atspi.Role.TEXT, Atspi.Role.ENTRY, Atspi.Role.DOCUMENT_TEXT):
                try:
                    t = node.get_text_iface()
                    if t is not None:
                        n = min(t.get_character_count(), 256)
                        if n > 0:
                            entry["value"] = t.get_text(0, n)
                except Exception:
                    pass
            elements.append(entry)
        kids = _atspi_children(node, 64)
        if kids is None or len(queue) + len(kids) > 512:
            complete = False
            break
        queue.extend(kids)
    return {
        "blank": False,
        "complete": complete,
        "documentKnown": False,
        "cgTitle": cg_title,
        "axTitle": ax_title,
        "elements": elements,
    }


def handle(req):
    op = req.get("op")
    if op == "ping":
        return {"ok": True, "value": {"pid": os.getpid()}}
    if op == "lock":
        return {"ok": True, "value": {"locked": is_desktop_locked()}}
    if op == "user":
        locked = is_desktop_locked()
        front = X11.frontmost() or {}
        return {"ok": True, "value": {"idleMs": X11.idle_ms(), "locked": locked, **front}}
    if op == "screen":
        return {"ok": True, "value": {"apps": X11.screen_apps()}}
    if op == "focus":
        w = req.get("window") or {}
        return {"ok": True, "value": probe_focus(int(w.get("pid", 0)), int(w.get("windowId", 0)))}
    if op == "windowState":
        w = req.get("window") or {}
        return {
            "ok": True,
            "value": probe_window_state(
                int(w.get("pid", 0)),
                int(w.get("windowId", 0)),
                bool(w.get("inspect", False)),
                bool(w.get("skipTableCells", False)),
            ),
        }
    if op == "coverAt":
        w = req.get("window") or {}
        at = w.get("at") or [0, 0]
        clear = X11.cover_at(
            int(w.get("windowId", 0)),
            int(w.get("pid", 0)),
            float(at[0]),
            float(at[1]),
            w.get("ignorePid"),
            bool(w.get("anyAbove", False)),
        )
        return {"ok": True, "value": {"clear": clear}}
    if op == "quit":
        pid = int(req.get("pid", 0))
        if pid > 1:
            os.kill(pid, signal.SIGTERM)
        return {"ok": True, "value": {}}
    return {"ok": False, "code": "unsupported", "error": f"unknown op {op}"}


def main():
    sys.stdout.write(json.dumps({"event": "ready", "pid": os.getpid()}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            res = handle(req)
            out = {"id": rid, **res}
        except Exception as exc:
            out = {"id": rid, "ok": False, "code": "failed", "error": str(exc)}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
