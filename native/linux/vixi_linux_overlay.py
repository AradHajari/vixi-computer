"""Native Linux GTK3 + Cairo overlay for Vixi Computer Use.

Speaks the exact same stdio NDJSON protocol as macOS `vixi-overlay` and Windows `vixi-overlay.exe`:
- Click-through RGBA transparent red border + soft inner glow + Vixi gradient arrow cursor + pill
- Non-activating frosted dark capsule bar ("Vixi is using this window | Take over | Stop")
- Handoff banner
Never steals keyboard focus or mouse cursor.
"""
import ctypes
import json
import math
import os
import queue
import sys
import threading
import time

import cairo
import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk


def _emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


class _X11Geom:
    def __init__(self):
        self.lib = None
        self.dpy = None
        if not os.environ.get("DISPLAY"):
            return
        try:
            self.lib = ctypes.CDLL("libX11.so.6")
            self.lib.XOpenDisplay.argtypes = [ctypes.c_char_p]
            self.lib.XOpenDisplay.restype = ctypes.c_void_p
            self.lib.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
            self.lib.XDefaultRootWindow.restype = ctypes.c_ulong
            self.lib.XGetGeometry.argtypes = [
                ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
                ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint),
                ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint),
            ]
            self.lib.XGetGeometry.restype = ctypes.c_int
            self.lib.XTranslateCoordinates.argtypes = [
                ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong,
                ctypes.c_int, ctypes.c_int,
                ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
                ctypes.POINTER(ctypes.c_ulong),
            ]
            self.lib.XTranslateCoordinates.restype = ctypes.c_int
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
            self.dpy = self.lib.XOpenDisplay(None)
            if self.dpy:
                self.root = self.lib.XDefaultRootWindow(self.dpy)
                self.a_state = self.lib.XInternAtom(self.dpy, b"_NET_WM_STATE", 0)
                self.a_hidden = self.lib.XInternAtom(self.dpy, b"_NET_WM_STATE_HIDDEN", 0)
        except Exception:
            self.dpy = None

    def is_hidden(self, wid):
        if not self.dpy:
            return False
        t, f, n, ba, prop = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong(), ctypes.c_void_p()
        rc = self.lib.XGetWindowProperty(
            self.dpy, wid, self.a_state, 0, 256, 0, 0,
            ctypes.byref(t), ctypes.byref(f), ctypes.byref(n), ctypes.byref(ba), ctypes.byref(prop),
        )
        if rc != 0 or not prop.value or f.value != 32:
            if prop.value:
                self.lib.XFree(prop)
            return False
        try:
            arr = (ctypes.c_ulong * n.value).from_address(prop.value)
            return any(int(arr[i]) == self.a_hidden for i in range(n.value))
        finally:
            self.lib.XFree(prop)

    def rect(self, wid):
        if not self.dpy:
            return None
        if self.is_hidden(wid):
            return (0, 0, 0, 0)
        root = ctypes.c_ulong()
        x, y = ctypes.c_int(), ctypes.c_int()
        w, h, bw, d = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
        if not self.lib.XGetGeometry(
            self.dpy, wid, ctypes.byref(root), ctypes.byref(x), ctypes.byref(y),
            ctypes.byref(w), ctypes.byref(h), ctypes.byref(bw), ctypes.byref(d),
        ):
            return None
        rx, ry = ctypes.c_int(), ctypes.c_int()
        ch = ctypes.c_ulong()
        if not self.lib.XTranslateCoordinates(
            self.dpy, wid, self.root, 0, 0, ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(ch)
        ):
            return None
        return (rx.value, ry.value, int(w.value), int(h.value))


X11 = _X11Geom()


def _rounded_rect(ctx, x, y, w, h, r):
    r = max(0.0, min(r, w / 2.0, h / 2.0))
    ctx.new_sub_path()
    ctx.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    ctx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    ctx.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    ctx.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    ctx.close_path()


class SessionWindow:
    def __init__(self, wid, strings, interactive):
        self.wid = wid
        self.strings = strings
        self.interactive = interactive
        self.state = "active"
        self.handoff = None
        self.bounds = None
        self.cursor_at = None
        self.cursor_label = ""
        self.cursor_hide_at = 0.0
        self.buttons = []

        self.glass = self._make_win(click_through=True)
        self.glass.connect("draw", self._draw_glass)

        self.bar = self._make_win(click_through=not interactive)
        self.bar.add_events(Gdk.EventMask.BUTTON_RELEASE_MASK)
        self.bar.connect("draw", self._draw_bar)
        self.bar.connect("button-release-event", self._on_bar_click)

    def _make_win(self, click_through):
        w = Gtk.Window(type=Gtk.WindowType.POPUP)
        w.set_decorated(False)
        w.set_app_paintable(True)
        w.set_accept_focus(False)
        w.set_focus_on_map(False)
        w.set_skip_taskbar_hint(True)
        w.set_skip_pager_hint(True)
        w.set_keep_above(True)
        visual = w.get_screen().get_rgba_visual()
        if visual is not None:
            w.set_visual(visual)
        w.realize()
        if click_through:
            try:
                w.input_shape_combine_region(cairo.Region())
            except Exception:
                pass
        return w

    def set_interactive(self, on):
        self.interactive = on
        try:
            if on:
                self.bar.input_shape_combine_region(None)
            else:
                self.bar.input_shape_combine_region(cairo.Region())
        except Exception:
            pass

    def sync(self):
        r = X11.rect(self.wid)
        if r is None:
            return False
        x, y, w, h = r
        if w <= 0 or h <= 0:
            self.glass.hide()
            self.bar.hide()
            return True
        if self.bounds != r:
            self.bounds = r
            self.glass.move(x, y)
            self.glass.resize(w, h)
            bw = min(max(360, w - 32), 460)
            bh = 44
            self.bar.move(x + (w - bw) // 2, y + h - bh - 14)
            self.bar.resize(bw, bh)
        self.glass.show()
        self.bar.show()
        self.glass.queue_draw()
        self.bar.queue_draw()
        return True

    def _draw_glass(self, widget, ctx):
        ctx.set_operator(cairo.OPERATOR_SOURCE)
        ctx.set_source_rgba(0, 0, 0, 0)
        ctx.paint()
        ctx.set_operator(cairo.OPERATOR_OVER)
        if not self.bounds:
            return False
        _, _, w, h = self.bounds
        alpha = 1.0 if self.state == "active" else (0.45 if self.state == "idle" else 0.0)
        if alpha > 0:
            if self.state == "active":
                for inset, a in ((4.0, 0.22), (7.5, 0.12), (11.5, 0.05)):
                    _rounded_rect(ctx, inset, inset, w - 2 * inset, h - 2 * inset, 10.0)
                    ctx.set_source_rgba(0.94, 0.25, 0.21, a)
                    ctx.set_line_width(4.0)
                    ctx.stroke()
            _rounded_rect(ctx, 1.5, 1.5, w - 3.0, h - 3.0, 10.0)
            ctx.set_source_rgba(0.94, 0.25, 0.21, alpha)
            ctx.set_line_width(3.0)
            ctx.stroke()

        if self.cursor_at and time.monotonic() < self.cursor_hide_at:
            cx, cy = self.cursor_at
            # Vixi gradient arrow cursor
            ctx.save()
            ctx.translate(cx, cy)
            ctx.move_to(0, 0)
            ctx.line_to(14, 7)
            ctx.line_to(7, 9)
            ctx.line_to(4, 16)
            ctx.close_path()
            grad = cairo.LinearGradient(0, 0, 14, 16)
            grad.add_color_stop_rgba(0, 0.35, 0.45, 0.96, 1.0)
            grad.add_color_stop_rgba(1, 0.56, 0.36, 0.95, 1.0)
            ctx.set_source(grad)
            ctx.fill_preserve()
            ctx.set_source_rgba(1, 1, 1, 0.95)
            ctx.set_line_width(1.2)
            ctx.stroke()
            ctx.restore()

            if self.cursor_label:
                ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
                ctx.set_font_size(12)
                ext = ctx.text_extents(self.cursor_label)
                pw, ph = ext.width + 20, 24
                px = max(8, min(cx - pw - 8, w - pw - 8))
                py = max(8, min(cy - 6, h - ph - 8))
                _rounded_rect(ctx, px, py, pw, ph, ph / 2)
                ctx.set_source_rgba(0.37, 0.39, 0.95, 0.95)
                ctx.fill()
                ctx.set_source_rgba(1, 1, 1, 1)
                ctx.move_to(px + 10, py + 16)
                ctx.show_text(self.cursor_label)
        return False

    def _draw_bar(self, widget, ctx):
        ctx.set_operator(cairo.OPERATOR_SOURCE)
        ctx.set_source_rgba(0, 0, 0, 0)
        ctx.paint()
        ctx.set_operator(cairo.OPERATOR_OVER)
        alloc = widget.get_allocation()
        w, h = float(alloc.width), float(alloc.height)
        _rounded_rect(ctx, 1, 1, w - 2, h - 2, h / 2)
        ctx.set_source_rgba(0.08, 0.08, 0.11, 0.92)
        ctx.fill_preserve()
        ctx.set_source_rgba(1, 1, 1, 0.14)
        ctx.set_line_width(1.0)
        ctx.stroke()

        # Exact Vixi logo (Brand.logoSquares + Brand.logoStar in 416x416 box)
        lx, ly, lsize = 14.0, (h - 20.0) / 2.0, 20.0
        ls = lsize / 416.0
        ctx.set_source_rgba(1.0, 1.0, 1.0, 1.0)
        for ox, oy in ((0.0, 0.0), (292.0, 0.0), (0.0, 292.0), (292.0, 292.0)):
            _rounded_rect(ctx, lx + ox * ls, ly + oy * ls, 124.0 * ls, 124.0 * ls, 30.0 * ls)
            ctx.fill()
        ctx.save()
        ctx.translate(lx, ly)
        ctx.scale(ls, ls)
        ctx.set_source_rgba(0.94, 0.25, 0.21, 1.0)
        def _rot(px, py, turn):
            dx, dy = px - 208.0, py - 208.0
            rx, ry = ((dx, dy), (-dy, dx), (-dx, -dy), (dy, -dx))[turn & 3]
            return 208.0 + rx, 208.0 + ry
        cur = [145.0, 21.0]
        ctx.new_path()
        ctx.move_to(cur[0], cur[1])
        def _arc_to(p1, p2, r):
            v1x, v1y = cur[0] - p1[0], cur[1] - p1[1]
            v2x, v2y = p2[0] - p1[0], p2[1] - p1[1]
            l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
            if l1 < 1e-4 or l2 < 1e-4:
                ctx.line_to(p1[0], p1[1]); cur[0], cur[1] = p1; return
            u1x, u1y = v1x / l1, v1y / l1
            u2x, u2y = v2x / l2, v2y / l2
            dot = max(-1.0, min(1.0, u1x * u2x + u1y * u2y))
            tan_h = math.tan(math.acos(dot) * 0.5)
            if abs(tan_h) < 1e-4:
                ctx.line_to(p1[0], p1[1]); cur[0], cur[1] = p1; return
            dist = r / tan_h
            t1 = (p1[0] + u1x * dist, p1[1] + u1y * dist)
            t2 = (p1[0] + u2x * dist, p1[1] + u2y * dist)
            cross = u1x * u2y - u1y * u2x
            nx, ny = (-u1y, u1x) if cross > 0 else (u1y, -u1x)
            ccx, ccy = t1[0] + nx * r, t1[1] + ny * r
            a1 = math.atan2(t1[1] - ccy, t1[0] - ccx)
            a2 = math.atan2(t2[1] - ccy, t2[0] - ccx)
            ctx.line_to(t1[0], t1[1])
            if cross > 0:
                ctx.arc_negative(ccx, ccy, r, a1, a2)
            else:
                ctx.arc(ccx, ccy, r, a1, a2)
            cur[0], cur[1] = t2
        for turn in range(4):
            tip = _rot(271.0, 21.0, turn)
            shoulder = _rot(271.0, 145.0, turn)
            arm = _rot(395.0, 145.0, turn)
            _arc_to((208.0, 208.0), tip, 11.0)
            ctx.line_to(tip[0], tip[1]); cur[0], cur[1] = tip
            _arc_to(shoulder, arm, 51.0)
            ctx.line_to(arm[0], arm[1]); cur[0], cur[1] = arm
        ctx.close_path()
        ctx.fill()
        ctx.restore()

        ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
        ctx.set_font_size(12.5)
        ctx.set_source_rgba(0.96, 0.96, 0.98, 1.0)
        status = self.handoff if self.handoff else self.strings.get("using", "Vixi is using this window")
        if not self.handoff:
            if self.state == "takeover":
                status = self.strings.get("youHaveIt", "You have this window")
            elif self.state == "stopped":
                status = self.strings.get("stopped", "Vixi stopped")
        ctx.move_to(38, h / 2 + 4.5)
        ctx.show_text(status[:46])

        self.buttons = []
        bx = w - 10
        def add_btn(action, label, danger=False):
            nonlocal bx
            ext = ctx.text_extents(label)
            bw = ext.width + 22
            bh = 28
            bx -= bw
            by = (h - bh) / 2
            _rounded_rect(ctx, bx, by, bw, bh, bh / 2)
            ctx.set_source_rgba(0.45, 0.14, 0.14, 0.95) if danger else ctx.set_source_rgba(0.20, 0.20, 0.24, 0.95)
            ctx.fill()
            ctx.set_source_rgba(1.0, 0.55, 0.52, 1.0) if danger else ctx.set_source_rgba(0.95, 0.95, 0.97, 1.0)
            ctx.move_to(bx + 11, by + 18)
            ctx.show_text(label)
            self.buttons.append((action, bx, by, bw, bh))
            bx -= 8

        if self.handoff:
            add_btn("handoff_continue", self.strings.get("continue", "Continue"))
        elif self.state in ("active", "idle"):
            add_btn("stop", self.strings.get("stop", "Stop"), danger=True)
            add_btn("takeover", self.strings.get("takeOver", "Take over"))
        elif self.state == "takeover":
            add_btn("handback", self.strings.get("handBack", "Hand back"))
        else:
            add_btn("dismiss", self.strings.get("dismiss", "Dismiss"))
        return False

    def _on_bar_click(self, widget, ev):
        if not self.interactive:
            return False
        for action, x, y, w, h in self.buttons:
            if x <= ev.x <= x + w and y <= ev.y <= y + h:
                _emit({"event": "button", "windowId": self.wid, "action": action})
                return True
        return False

    def destroy(self):
        self.glass.destroy()
        self.bar.destroy()


class OverlayApp:
    def __init__(self):
        self.sessions = {}
        self.strings = {}
        self.interactive = True
        self.cmds = queue.Queue()

    def start(self):
        _emit({"event": "ready", "pid": os.getpid()})
        t = threading.Thread(target=self._read_stdin, daemon=True)
        t.start()
        GLib.timeout_add(60, self._tick)
        Gtk.main()

    def _read_stdin(self):
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                self.cmds.put(json.loads(line))
            except Exception:
                continue
        GLib.idle_add(Gtk.main_quit)

    def _tick(self):
        while True:
            try:
                cmd = self.cmds.get_nowait()
            except queue.Empty:
                break
            self._handle(cmd)
        gone = []
        for wid, sess in list(self.sessions.items()):
            if not sess.sync():
                gone.append(wid)
        for wid in gone:
            s = self.sessions.pop(wid, None)
            if s:
                s.destroy()
            _emit({"event": "window_closed", "windowId": wid})
        return True

    def _handle(self, cmd):
        op = cmd.get("op")
        if op == "strings":
            self.strings = cmd.get("strings") or {}
            for s in self.sessions.values():
                s.strings = self.strings
        elif op == "interactive":
            self.interactive = bool(cmd.get("on", True))
            for s in self.sessions.values():
                s.set_interactive(self.interactive)
        elif op == "set":
            wid = cmd.get("windowId")
            if wid is None:
                return
            s = self.sessions.get(wid)
            if s is None:
                s = SessionWindow(wid, self.strings, self.interactive)
                self.sessions[wid] = s
            s.state = cmd.get("state", "active")
            s.sync()
        elif op == "cursor":
            wid = cmd.get("windowId")
            cid = cmd.get("id")
            cur = cmd.get("cursor") or {}
            s = self.sessions.get(wid)
            vis = False
            if s is not None:
                at = cur.get("at")
                if isinstance(at, dict) and "x" in at and "y" in at:
                    s.cursor_at = (float(at["x"]), float(at["y"]))
                    s.cursor_label = str(cur.get("label") or "")[:80]
                    s.cursor_hide_at = time.monotonic() + 3.5
                    vis = True
                elif s.bounds:
                    s.cursor_at = (s.bounds[2] - 42.0, s.bounds[3] - 42.0)
                    s.cursor_label = str(cur.get("label") or "")[:80]
                    s.cursor_hide_at = time.monotonic() + 3.0
                    vis = True
                s.glass.queue_draw()
            if cid is not None:
                _emit({"event": "cursor", "id": cid, "ms": 0, "visible": vis})
        elif op == "handoff":
            wid = cmd.get("windowId")
            s = self.sessions.get(wid)
            if s is not None:
                s.handoff = None if cmd.get("open") is False else str(cmd.get("message") or "")
        elif op == "remove":
            wid = cmd.get("windowId")
            s = self.sessions.pop(wid, None)
            if s:
                s.destroy()


if __name__ == "__main__":
    OverlayApp().start()
