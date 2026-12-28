"""Narrowly-scoped local painting bridge for Vixi Computer Use (Windows & Linux).

Only exposes safe painting primitives (info, set_color, set_brush, paint_strokes, save)
authenticated with a per-process 256-bit token written under ~/.vixi-computer/bridges/.
Never executes arbitrary code and never steals mouse cursor or keyboard focus.
"""
import atexit
import hmac
import json
import os
import queue
import secrets
import socket
import threading
import time

from krita import Extension, Krita, ManagedColor
from PyQt5.QtCore import QPoint, QPointF, QTimer
from PyQt5.QtGui import QColor, QPainterPath
from PyQt5.QtWidgets import QApplication, QMdiArea, QOpenGLWidget


def _vixi_home():
    return os.environ.get("VIXI_COMPUTER_HOME") or os.path.join(
        os.path.expanduser("~"), ".vixi-computer"
    )


def _find_canvas_widget(qwin):
    """Locate the active Krita canvas widget inside the main window."""
    # Prefer QOpenGLWidget inside QMdiArea (standard Krita OpenGL canvas)
    for mdi in qwin.findChildren(QMdiArea):
        sub = mdi.activeSubWindow()
        if sub is not None:
            for gl in sub.findChildren(QOpenGLWidget):
                if gl.isVisible() and gl.width() > 64 and gl.height() > 64:
                    return gl
            w = sub.widget()
            if w is not None and w.isVisible() and w.width() > 64 and w.height() > 64:
                return w
    for gl in qwin.findChildren(QOpenGLWidget):
        if gl.isVisible() and gl.width() > 64 and gl.height() > 64:
            return gl
    return None


def _canvas_geometry_in_window(app, view):
    """Return (win_rect, canvas_rect_in_window, doc_rect_in_window) in physical/logical px."""
    win = app.activeWindow()
    if win is None:
        return None
    qwin = win.qwindow()
    if qwin is None:
        return None
    doc = app.activeDocument()
    if doc is None:
        return None
    dpr = float(qwin.devicePixelRatioF()) if hasattr(qwin, "devicePixelRatioF") else 1.0
    frame = qwin.frameGeometry()
    # Top-left of outer window frame in global logical coordinates
    win_origin = frame.topLeft()
    canvas_widget = _find_canvas_widget(qwin)
    if canvas_widget is not None:
        tl = canvas_widget.mapToGlobal(QPoint(0, 0))
        cw = float(canvas_widget.width())
        ch = float(canvas_widget.height())
        cx = float(tl.x() - win_origin.x())
        cy = float(tl.y() - win_origin.y())
    else:
        cx, cy = 0.0, 0.0
        cw, ch = float(qwin.width()), float(qwin.height())

    # Compute where the document image sits inside the canvas widget.
    # Krita centers the document in the viewport at view.canvas().zoomLevel() * (doc_px / dpr).
    canvas = view.canvas() if view is not None else None
    doc_w = float(doc.width())
    doc_h = float(doc.height())
    res = float(doc.resolution()) if hasattr(doc, "resolution") else 72.0
    # In Krita Python API, canvas.zoomLevel() is relative to 72 ppi (1.0 == 100% at 72 ppi).
    # Actual screen-pixel scale of 1 image pixel:
    zoom = float(canvas.zoomLevel()) if canvas is not None else 1.0
    # Effective displayed size of document inside canvas widget in logical px:
    # Krita uses: display_px = doc_px * zoom * (72.0 / res) / dpr (approx) — verify via fit!
    scale_logical = zoom * (72.0 / max(res, 1.0)) / max(dpr, 1.0)
    disp_w = doc_w * scale_logical
    disp_h = doc_h * scale_logical
    # Clamp sanity if zoomLevel behaves as pure 1:1 pixel ratio (Krita 5.x returns display ratio)
    if disp_w <= 1.0 or disp_h <= 1.0:
        scale_logical = min(cw / max(doc_w, 1.0), ch / max(doc_h, 1.0))
        disp_w = doc_w * scale_logical
        disp_h = doc_h * scale_logical
    # Centered document rect inside canvas widget (in physical window-relative pixels matching WGC)
    doc_x_log = cx + (cw - disp_w) * 0.5
    doc_y_log = cy + (ch - disp_h) * 0.5
    return {
        "dpr": dpr,
        "window_logical": [float(frame.x()), float(frame.y()), float(frame.width()), float(frame.height())],
        "window_physical": [
            float(frame.x()) * dpr,
            float(frame.y()) * dpr,
            float(frame.width()) * dpr,
            float(frame.height()) * dpr,
        ],
        "canvas_in_window": [cx * dpr, cy * dpr, cw * dpr, ch * dpr],
        "doc_in_window": [doc_x_log * dpr, doc_y_log * dpr, disp_w * dpr, disp_h * dpr],
        "doc_size": [doc_w, doc_h],
        "zoom": zoom,
        "resolution": res,
    }


def _build_smooth_path(pts):
    """Build a smooth QPainterPath (Catmull-Rom -> cubic Bezier) from [(x, y), ...]."""
    path = QPainterPath()
    if not pts:
        return path
    path.moveTo(QPointF(pts[0][0], pts[0][1]))
    n = len(pts)
    if n == 1:
        path.lineTo(QPointF(pts[0][0] + 0.1, pts[0][1] + 0.1))
        return path
    if n == 2:
        path.lineTo(QPointF(pts[1][0], pts[1][1]))
        return path
    for i in range(n - 1):
        p0 = pts[i - 1] if i > 0 else pts[i]
        p1 = pts[i]
        p2 = pts[i + 1]
        p3 = pts[i + 2] if i + 2 < n else pts[i + 1]
        c1x = p1[0] + (p2[0] - p0[0]) / 6.0
        c1y = p1[1] + (p2[1] - p0[1]) / 6.0
        c2x = p2[0] - (p3[0] - p1[0]) / 6.0
        c2y = p2[1] - (p3[1] - p1[1]) / 6.0
        path.cubicTo(QPointF(c1x, c1y), QPointF(c2x, c2y), QPointF(p2[0], p2[1]))
    return path


class VixiBridgeExtension(Extension):
    def __init__(self, parent):
        super().__init__(parent)
        self._queue = queue.Queue()
        self._token = secrets.token_hex(32)
        self._info_path = None
        self._server = None
        self._timer = None
        self._stopped = False

    def setup(self):
        pass

    def createActions(self, window):
        if self._server is None:
            self._start_server()

    def _start_server(self):
        bridges_dir = os.path.join(_vixi_home(), "bridges")
        try:
            os.makedirs(bridges_dir, exist_ok=True)
        except Exception:
            return

        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        port = srv.getsockname()[1]
        srv.listen(8)
        srv.settimeout(0.5)
        self._server = srv

        info_path = os.path.join(bridges_dir, f"krita-{os.getpid()}.json")
        self._info_path = info_path
        tmp_path = info_path + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump({"pid": os.getpid(), "port": port, "token": self._token}, f)
        if os.name != "nt":
            try:
                os.chmod(tmp_path, 0o600)
            except Exception:
                pass
        os.replace(tmp_path, info_path)
        atexit.register(self._cleanup)

        t = threading.Thread(target=self._accept_loop, name="vixi-krita-bridge", daemon=True)
        t.start()

        # Process queued bridge requests on Qt's main GUI thread via QTimer
        self._timer = QTimer(QApplication.instance())
        self._timer.setInterval(8)
        self._timer.timeout.connect(self._drain_queue)
        self._timer.start()

    def _cleanup(self):
        self._stopped = True
        if self._server is not None:
            try:
                self._server.close()
            except Exception:
                pass
        if self._info_path and os.path.exists(self._info_path):
            try:
                os.remove(self._info_path)
            except Exception:
                pass

    def _accept_loop(self):
        while not self._stopped:
            try:
                conn, _addr = self._server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(
                target=self._handle_client, args=(conn,), daemon=True
            ).start()

    def _handle_client(self, conn):
        try:
            conn.settimeout(30.0)
            buf = b""
            while b"\n" not in buf and len(buf) < 4 * 1024 * 1024:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf += chunk
            line = buf.split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
            if not line:
                return
            req = json.loads(line)
            tok = req.get("token", "")
            if not isinstance(tok, str) or not hmac.compare_digest(tok, self._token):
                resp = {"ok": False, "error": "unauthorized"}
            else:
                done = threading.Event()
                cancelled = threading.Event()
                holder = {}
                self._queue.put((req, done, cancelled, holder))
                if not done.wait(25.0):
                    cancelled.set()
                    resp = {"ok": False, "error": "timeout"}
                else:
                    resp = holder.get("resp", {"ok": False, "error": "empty"})
            conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
        except Exception as exc:
            try:
                conn.sendall((json.dumps({"ok": False, "error": str(exc)}) + "\n").encode("utf-8"))
            except Exception:
                pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def _drain_queue(self):
        while True:
            try:
                req, done, cancelled, holder = self._queue.get_nowait()
            except queue.Empty:
                break
            if cancelled.is_set():
                continue
            try:
                holder["resp"] = self._dispatch(req)
            except Exception as exc:
                holder["resp"] = {"ok": False, "error": str(exc)}
            finally:
                done.set()

    def _active(self, window_title=None):
        app = Krita.instance()
        win = app.activeWindow()
        doc = app.activeDocument()
        view = win.activeView() if win is not None else None
        if doc is None or view is None:
            raise RuntimeError("no active Krita document or view")
        if window_title:
            wt = str(window_title).lower()
            base = os.path.basename(doc.fileName() or "").lower()
            dname = str(doc.name() or "").lower()
            if (base and base not in wt) and (dname and dname not in wt):
                raise RuntimeError(f"active Krita document does not match authorized window {window_title!r}")
        node = doc.activeNode()
        if node is None:
            raise RuntimeError("no active Krita layer")
        return app, win, doc, view, node

    def _dispatch(self, req):
        op = req.get("op")
        if op == "ping":
            return {"ok": True, "pid": os.getpid()}

        app, win, doc, view, node = self._active(req.get("windowTitle"))

        if op == "info":
            geom = _canvas_geometry_in_window(app, view)
            fg = view.foregroundColor()
            qc = fg.colorForCanvas(view.canvas()) if fg is not None else QColor(0, 0, 0)
            return {
                "ok": True,
                "pid": os.getpid(),
                "fileName": doc.fileName(),
                "name": doc.name(),
                "width": doc.width(),
                "height": doc.height(),
                "layer": node.name(),
                "color": qc.name(),
                "brushSize": float(view.brushSize()),
                "opacity": float(view.paintingOpacity()),
                "geom": geom,
            }

        if op == "set_color":
            hex_color = str(req.get("color", "")).strip()
            if not hex_color.startswith("#"):
                hex_color = "#" + hex_color
            qc = QColor(hex_color)
            if not qc.isValid():
                return {"ok": False, "error": f"invalid color: {hex_color}"}
            mc = ManagedColor.fromQColor(qc, view.canvas())
            view.setForeGroundColor(mc)
            return {"ok": True, "color": qc.name()}

        if op == "set_brush":
            if "size" in req and req["size"] is not None:
                size = max(1.0, min(1000.0, float(req["size"])))
                view.setBrushSize(size)
            if "opacity" in req and req["opacity"] is not None:
                opac = max(0.01, min(1.0, float(req["opacity"])))
                view.setPaintingOpacity(opac)
            return {
                "ok": True,
                "brushSize": float(view.brushSize()),
                "opacity": float(view.paintingOpacity()),
            }

        if op == "paint_strokes":
            strokes = req.get("strokes")
            if not isinstance(strokes, list) or not strokes:
                return {"ok": False, "error": "strokes required"}
            coord_space = req.get("coordSpace", "window")
            geom = _canvas_geometry_in_window(app, view)
            dx0, dy0, dw, dh = geom["doc_in_window"]
            doc_w, doc_h = geom["doc_size"]

            if "color" in req and req["color"]:
                qc = QColor(str(req["color"]))
                if qc.isValid():
                    view.setForeGroundColor(ManagedColor.fromQColor(qc, view.canvas()))
            if "brushSize" in req and req["brushSize"] is not None:
                view.setBrushSize(max(1.0, min(1000.0, float(req["brushSize"]))))
            if "opacity" in req and req["opacity"] is not None:
                view.setPaintingOpacity(max(0.01, min(1.0, float(req["opacity"]))))

            painted = 0
            for flat in strokes:
                if not isinstance(flat, list) or len(flat) < 4 or len(flat) % 2 != 0:
                    continue
                pts = []
                for i in range(0, len(flat), 2):
                    x, y = float(flat[i]), float(flat[i + 1])
                    if coord_space == "document":
                        ix, iy = x, y
                    else:
                        # Map window-relative physical pixel -> document image pixel
                        ix = (x - dx0) * (doc_w / max(dw, 1.0))
                        iy = (y - dy0) * (doc_h / max(dh, 1.0))
                    pts.append((ix, iy))
                path = _build_smooth_path(pts)
                node.paintPath(path, "ForegroundColor", "None")
                painted += 1
            doc.refreshProjection()
            return {"ok": True, "painted": painted, "doc_in_window": geom["doc_in_window"]}

        if op == "save":
            # Only save the already-open document in place (never write arbitrary paths).
            if not doc.fileName():
                return {"ok": False, "error": "document has no file path; save manually first"}
            prev_batch = bool(doc.batchmode())
            try:
                doc.setBatchmode(True)
                saved = bool(doc.save())
            finally:
                doc.setBatchmode(prev_batch)
            return {"ok": saved, "fileName": doc.fileName()}

        return {"ok": False, "error": f"unknown op: {op}"}


Krita.instance().addExtension(VixiBridgeExtension(Krita.instance()))
