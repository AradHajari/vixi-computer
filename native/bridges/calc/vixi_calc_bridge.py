"""Narrowly-scoped persistent UNO bridge for LibreOffice Calc (Windows & Linux).

Communicates over private stdin/stdout NDJSON with Vixi Computer Use.
Connects to an existing LibreOffice instance over its local UNO pipe and executes
ONLY safe spreadsheet operations (info, select, write_cells, format, sort, chart, save)
with zero mouse cursor movement and zero keyboard focus steal.
"""
import json
import os
import re
import sys
import time
import uno
from com.sun.star.beans import PropertyValue


def to_url(p):
    return "file:///" + os.path.abspath(p).replace("\\", "/").replace(" ", "%20")


def pv(name, value):
    p = PropertyValue()
    p.Name = name
    p.Value = value
    return p


def col_name(idx):
    s = ""
    n = idx + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        s = chr(65 + rem) + s
    return s


def cell_ref(col, row):
    return f"{col_name(col)}{row + 1}"


def parse_cell(ref):
    m = re.match(r"^\$?([A-Za-z]{1,3})\$?([1-9]\d*)$", ref.strip())
    if not m:
        return None
    col = 0
    for ch in m.group(1).upper():
        col = col * 26 + (ord(ch) - 64)
    return col - 1, int(m.group(2)) - 1


def parse_range(addr):
    parts = addr.strip().split(":")
    a = parse_cell(parts[0])
    if a is None:
        return None
    if len(parts) == 1:
        return a[0], a[1], a[0], a[1]
    b = parse_cell(parts[1])
    if b is None:
        return None
    return min(a[0], b[0]), min(a[1], b[1]), max(a[0], b[0]), max(a[1], b[1])


class CalcBridge:
    def __init__(self, pipe_name):
        self.pipe_name = pipe_name
        self.ctx = None
        self.desktop = None
        self.connect()

    def connect(self):
        local_ctx = uno.getComponentContext()
        resolver = local_ctx.ServiceManager.createInstanceWithContext(
            "com.sun.star.bridge.UnoUrlResolver", local_ctx
        )
        last_err = None
        for _ in range(40):
            try:
                self.ctx = resolver.resolve(
                    f"uno:pipe,name={self.pipe_name};urp;StarOffice.ComponentContext"
                )
                break
            except Exception as e:
                last_err = e
                time.sleep(0.15)
        if self.ctx is None:
            raise RuntimeError(f"failed to connect to UNO pipe {self.pipe_name}: {last_err}")
        self.desktop = self.ctx.ServiceManager.createInstanceWithContext(
            "com.sun.star.frame.Desktop", self.ctx
        )

    def _norm_title(self, s):
        t = str(s or "").strip()
        for suf in (" — LibreOffice Calc", " - LibreOffice Calc", " — LibreOffice", " - LibreOffice"):
            if t.lower().endswith(suf.lower()):
                t = t[: -len(suf)].strip()
        return t.lower()

    def _calc_doc(self, window_title=None):
        want = self._norm_title(window_title)
        if not want:
            raise RuntimeError("windowTitle required to bind Calc document")
        frames = self.desktop.getFrames()
        matches = []
        for i in range(frames.getCount()):
            frame = frames.getByIndex(i)
            ctrl = frame.getController()
            if ctrl is None:
                continue
            model = ctrl.getModel()
            if model is None:
                continue
            if not model.supportsService("com.sun.star.sheet.SpreadsheetDocument"):
                continue
            mt = self._norm_title(getattr(model, "Title", ""))
            if mt and (mt == want or mt in want or want in mt):
                matches.append(model)
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise RuntimeError("multiple Calc documents match windowTitle; refusing ambiguous edit")
        raise RuntimeError(f"no Calc document matched windowTitle {window_title!r}")

    def _active_sheet(self, doc, sheet_name=None):
        if sheet_name and doc.Sheets.hasByName(sheet_name):
            return doc.Sheets.getByName(sheet_name)
        ctrl = doc.getCurrentController()
        if ctrl is not None:
            return ctrl.getActiveSheet()
        return doc.Sheets.getByIndex(0)

    def _selection_address(self, doc):
        ctrl = doc.getCurrentController()
        if ctrl is None:
            return "A1"
        sel = ctrl.getSelection()
        try:
            addr = sel.getRangeAddress()
            a = cell_ref(addr.StartColumn, addr.StartRow)
            b = cell_ref(addr.EndColumn, addr.EndRow)
            return a if a == b else f"{a}:{b}"
        except Exception:
            return "A1"

    def handle(self, req):
        op = req.get("op")
        if op == "ping":
            return {"ok": True, "pipe": self.pipe_name}

        doc = self._calc_doc(req.get("windowTitle"))
        sheet = self._active_sheet(doc, req.get("sheet"))
        ctrl = doc.getCurrentController()

        if op == "info":
            cursor = sheet.createCursor()
            cursor.gotoStartOfUsedArea(False)
            cursor.gotoEndOfUsedArea(True)
            ua = cursor.getRangeAddress()
            max_r = min(ua.EndRow, 80)
            max_c = min(ua.EndColumn, 25)
            rows = []
            for r in range(ua.StartRow, max_r + 1):
                row_items = []
                non_empty = False
                for c in range(ua.StartColumn, max_c + 1):
                    cell = sheet.getCellByPosition(c, r)
                    t = cell.getType().value
                    if t == "EMPTY":
                        row_items.append("")
                    elif t == "FORMULA":
                        non_empty = True
                        row_items.append(f"{cell.getString()} [{cell.getFormula()}]")
                    else:
                        non_empty = True
                        row_items.append(cell.getString())
                if non_empty:
                    rows.append({"row": r + 1, "startCol": col_name(ua.StartColumn), "values": row_items})
            charts = []
            for name in list(sheet.Charts.getElementNames()):
                ch = sheet.Charts.getByName(name)
                title_str = ""
                try:
                    eo = ch.getEmbeddedObject()
                    if eo.HasMainTitle:
                        title_str = eo.Title.String
                except Exception:
                    pass
                charts.append({"name": name, "title": title_str})
            sel_addr = self._selection_address(doc)
            # Active cell input line text
            parsed = parse_range(sel_addr)
            active_formula = ""
            if parsed:
                c0 = sheet.getCellByPosition(parsed[0], parsed[1])
                active_formula = c0.getFormula() or c0.getString()
            return {
                "ok": True,
                "title": doc.Title,
                "url": doc.URL,
                "sheet": sheet.Name,
                "sheets": list(doc.Sheets.getElementNames()),
                "selection": sel_addr,
                "inputLine": active_formula,
                "usedRange": f"{cell_ref(ua.StartColumn, ua.StartRow)}:{cell_ref(ua.EndColumn, ua.EndRow)}",
                "rows": rows,
                "charts": charts,
            }

        if op == "select":
            addr = str(req.get("range", "A1")).strip()
            rng = sheet.getCellRangeByName(addr)
            if ctrl is not None:
                ctrl.select(rng)
            return {"ok": True, "selection": self._selection_address(doc)}

        if op == "write_cells":
            start = str(req.get("at") or self._selection_address(doc)).split(":")[0]
            pos = parse_cell(start)
            if pos is None:
                return {"ok": False, "error": f"invalid cell: {start}"}
            sc, sr = pos
            # Accept either `rows` (2D array) or `text` (tab/newline delimited)
            if "rows" in req and isinstance(req["rows"], list):
                grid = req["rows"]
            else:
                text = str(req.get("text", ""))
                # Strip a single trailing newline (like pressing Enter at end of type)
                if text.endswith("\n"):
                    text = text[:-1]
                grid = [line.split("\t") for line in text.split("\n")]
            last_c, last_r = sc, sr
            for dr, row in enumerate(grid):
                for dc, raw in enumerate(row):
                    c = sc + dc
                    r = sr + dr
                    last_c, last_r = c, r
                    cell = sheet.getCellByPosition(c, r)
                    if raw is None or raw == "":
                        continue
                    if isinstance(raw, (int, float)):
                        cell.setValue(float(raw))
                        continue
                    s = str(raw)
                    if s.startswith("="):
                        cell.setFormula(s)
                    else:
                        # Parse clean numbers (including optional leading $ or trailing %)
                        num_s = s.strip()
                        try:
                            if re.match(r"^-?\d+(\.\d+)?$", num_s):
                                cell.setValue(float(num_s))
                            else:
                                cell.setString(s)
                        except Exception:
                            cell.setString(s)
            doc.calculateAll()
            if ctrl is not None:
                next_r = last_r + (1 if len(grid) == 1 and str(req.get("text", "")).endswith("\n") else 0)
                ctrl.select(sheet.getCellByPosition(sc if len(grid) > 1 else last_c, next_r))
            return {"ok": True, "selection": self._selection_address(doc)}

        if op == "format":
            addr = str(req.get("range") or self._selection_address(doc))
            rng = sheet.getCellRangeByName(addr)
            kind = str(req.get("kind", "")).lower()
            locale = uno.createUnoStruct("com.sun.star.lang.Locale")
            locale.Language = "en"
            locale.Country = "US"
            nf = doc.NumberFormats
            if kind in ("currency", "money"):
                fmt = str(req.get("pattern") or "$#,##0.00")
                key = nf.queryKey(fmt, locale, True)
                if key == -1:
                    key = nf.addNew(fmt, locale)
                rng.NumberFormat = key
            elif kind in ("percent", "percentage"):
                fmt = str(req.get("pattern") or "0.0%")
                key = nf.queryKey(fmt, locale, True)
                if key == -1:
                    key = nf.addNew(fmt, locale)
                rng.NumberFormat = key
            elif kind == "number":
                fmt = str(req.get("pattern") or "#,##0")
                key = nf.queryKey(fmt, locale, True)
                if key == -1:
                    key = nf.addNew(fmt, locale)
                rng.NumberFormat = key
            if req.get("bold") is True:
                rng.CharWeight = 150.0
            elif req.get("bold") is False:
                rng.CharWeight = 100.0
            if req.get("autofit") is True:
                ra = rng.getRangeAddress()
                for c in range(ra.StartColumn, ra.EndColumn + 1):
                    sheet.Columns.getByIndex(c).OptimalWidth = True
            return {"ok": True, "range": addr}

        if op == "sort":
            addr = str(req.get("range") or self._selection_address(doc))
            rng = sheet.getCellRangeByName(addr)
            ra = rng.getRangeAddress()
            by = req.get("by", 0)
            if isinstance(by, str):
                m = re.match(r"^([A-Za-z]{1,3})$", by.strip())
                if m:
                    col = 0
                    for ch in m.group(1).upper():
                        col = col * 26 + (ord(ch) - 64)
                    field = max(0, (col - 1) - ra.StartColumn)
                else:
                    field = int(by)
            else:
                field = int(by)
            asc = bool(req.get("ascending", False))
            has_header = bool(req.get("hasHeader", False))
            sf = uno.createUnoStruct("com.sun.star.util.SortField")
            sf.Field = field
            sf.SortAscending = asc
            rng.sort((
                pv("SortFields", uno.Any("[]com.sun.star.util.SortField", (sf,))),
                pv("ContainsHeader", has_header),
            ))
            doc.calculateAll()
            return {"ok": True, "range": addr, "field": field, "ascending": asc}

        if op == "chart":
            name = str(req.get("name") or "Chart1")
            ranges = req.get("ranges") or []
            if isinstance(ranges, str):
                ranges = [r.strip() for r in ranges.split(",") if r.strip()]
            if not ranges:
                return {"ok": False, "error": "ranges required"}
            addrs = tuple(sheet.getCellRangeByName(r).getRangeAddress() for r in ranges)
            if sheet.Charts.hasByName(name):
                sheet.Charts.removeByName(name)
            rect = uno.createUnoStruct("com.sun.star.awt.Rectangle")
            rect.X = int(req.get("x", 500))
            rect.Y = int(req.get("y", 7500))
            rect.Width = int(req.get("width", 16000))
            rect.Height = int(req.get("height", 9500))
            sheet.Charts.addNewByName(
                name, rect, addrs, bool(req.get("columnHeaders", True)), bool(req.get("rowHeaders", True))
            )
            chart_doc = sheet.Charts.getByName(name).getEmbeddedObject()
            title = str(req.get("title") or "").strip()
            if title:
                chart_doc.HasMainTitle = True
                chart_doc.Title.String = title
            chart_doc.Diagram = chart_doc.createInstance("com.sun.star.chart.BarDiagram")
            chart_doc.Diagram.Vertical = bool(req.get("horizontal", False))
            return {"ok": True, "name": name, "title": title}

        if op == "save":
            path = req.get("path")
            if path:
                allowed_root = os.path.realpath(
                    os.environ.get("VIXI_CALC_SAVE_DIR") or os.path.join(os.path.expanduser("~"), "Desktop")
                )
                raw = str(path).strip()
                if not raw.lower().endswith(".ods"):
                    return {"ok": False, "error": "only .ods destinations are allowed"}
                cand = raw if os.path.isabs(raw) else os.path.join(allowed_root, raw)
                parent_real = os.path.realpath(os.path.dirname(cand))
                dest_real = os.path.join(parent_real, os.path.basename(cand))
                try:
                    if os.path.commonpath([allowed_root, dest_real]) != allowed_root:
                        return {"ok": False, "error": f"save destination outside allowed folder: {allowed_root}"}
                except ValueError:
                    return {"ok": False, "error": "save destination outside allowed folder"}
                doc.storeAsURL(to_url(dest_real), (pv("FilterName", "calc8"),))
                return {"ok": True, "path": dest_real}
            if doc.URL:
                doc.store()
                return {"ok": True, "url": doc.URL}
            return {"ok": False, "error": "path required for unsaved document"}

        return {"ok": False, "error": f"unknown op: {op}"}


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("usage: vixi_calc_bridge.py <pipe_name>\n")
        sys.exit(2)
    bridge = CalcBridge(sys.argv[1])
    sys.stdout.write(json.dumps({"event": "ready", "pipe": sys.argv[1]}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            rid = req.get("id")
            res = bridge.handle(req)
            out = {"id": rid, **res}
        except Exception as exc:
            out = {"id": req.get("id") if isinstance(req, dict) else None, "ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
