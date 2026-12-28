// Cross-platform zero-interference app bridges (Krita pykrita & LibreOffice Calc UNO) for Windows & Linux.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { Args } from "../desk.ts";
import type { Failure } from "../driver/results.ts";
import type { WindowPoint } from "../overlay.ts";
import { PenError } from "../pen.ts";
import type { AppWindow } from "../windows.ts";
import {
  calcInfo,
  calcOp,
  closeCalcBridges,
  formatCalcBridgeSection,
  isCalcWindow,
} from "./calc.ts";
import {
  formatKritaBridgeSection,
  hasKritaBridge,
  isKritaWindow,
  kritaInfo,
  kritaPaintStrokes,
  kritaSave,
  kritaSetBrush,
  kritaSetColor,
} from "./krita.ts";

export { closeCalcBridges, hasKritaBridge, isCalcWindow, isKritaWindow, kritaPaintStrokes };

export function isBridgeRef(ref: unknown): ref is string {
  return typeof ref === "string" && (ref.startsWith("vixi_krita_") || ref.startsWith("vixi_calc_"));
}

function resolveApprovedCalcSavePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !/\.ods$/i.test(trimmed)) {
    throw new PenError("invalid", "Calc bridge save destination must end with .ods");
  }
  const baseRoot = process.env.VIXI_CALC_SAVE_DIR || NodePath.join(NodeOS.homedir(), "Desktop");
  const allowedRoot = NodeFS.existsSync(baseRoot)
    ? NodeFS.realpathSync(baseRoot)
    : NodePath.resolve(baseRoot);
  const candidate = NodePath.isAbsolute(trimmed)
    ? NodePath.resolve(trimmed)
    : NodePath.resolve(allowedRoot, trimmed);
  const parentDir = NodePath.dirname(candidate);
  const resolvedParent = NodeFS.existsSync(parentDir) ? NodeFS.realpathSync(parentDir) : parentDir;
  const resolvedDest = NodePath.join(resolvedParent, NodePath.basename(candidate));
  const rel = NodePath.relative(allowedRoot, resolvedDest);
  if (rel.startsWith("..") || NodePath.isAbsolute(rel)) {
    throw new PenError(
      "invalid",
      `save destination must stay inside the approved folder (${allowedRoot})`,
    );
  }
  return resolvedDest;
}

/** Optional live bridge supplement appended to `computer_observe` text for Krita or Calc. */
export async function observeBridgeSupplement(
  window: AppWindow,
  shot: { width: number; height: number } | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (isKritaWindow(window)) {
    const info = await kritaInfo(window.pid, window.title, signal);
    if (info) {
      return formatKritaBridgeSection(
        info,
        shot?.width,
        shot?.height,
        window.bounds?.width,
        window.bounds?.height,
      );
    }
  }
  if (isCalcWindow(window)) {
    const info = await calcInfo(window.pid, window.title, signal);
    if (info) return formatCalcBridgeSection(info);
  }
  return undefined;
}

/**
 * Intercept a `computer_act` step when a zero-interference Krita or Calc bridge is active.
 * Returns `undefined` when the step should proceed normally via cua-driver / Pen;
 * returns `{ handled: true, failure? }` when the bridge handled it.
 */
export async function tryBridgeStep(
  window: AppWindow,
  tool: string,
  args: Args,
  signal: AbortSignal,
): Promise<{ handled: true; failure?: Failure } | undefined> {
  try {
    if (isKritaWindow(window) && hasKritaBridge(window.pid)) {
      const ref = typeof args.ref === "string" ? args.ref : undefined;
      if (ref === "vixi_krita_color" && (tool === "set_value" || tool === "type")) {
        const val = String(args.value ?? args.text ?? "").trim();
        await kritaSetColor(window.pid, val, window.title, signal);
        return { handled: true };
      }
      if (ref === "vixi_krita_size" && (tool === "set_value" || tool === "type")) {
        const n = Number(String(args.value ?? args.text ?? "").replace(/[^\d.]/g, ""));
        if (!Number.isFinite(n) || n <= 0) {
          return {
            handled: true,
            failure: { code: "invalid", message: "brush size must be a positive number" },
          };
        }
        await kritaSetBrush(window.pid, { size: n }, window.title, signal);
        return { handled: true };
      }
      if (ref === "vixi_krita_opacity" && (tool === "set_value" || tool === "type")) {
        const raw = Number(String(args.value ?? args.text ?? "").replace(/[^\d.]/g, ""));
        const opac = raw > 1 ? raw / 100 : raw;
        if (!Number.isFinite(opac) || opac <= 0) {
          return {
            handled: true,
            failure: { code: "invalid", message: "opacity must be between 0.01 and 1" },
          };
        }
        await kritaSetBrush(window.pid, { opacity: opac }, window.title, signal);
        return { handled: true };
      }
      if (
        (ref === "vixi_krita_save" && tool === "click") ||
        (tool === "press" && /^(ctrl|cmd)\+s$/i.test(String(args.key ?? ""))) ||
        (tool === "menu" &&
          Array.isArray(args.path) &&
          /^save$/i.test(String(args.path.at(-1) ?? "")))
      ) {
        await kritaSave(window.pid, window.title, signal);
        return { handled: true };
      }
      if (ref?.startsWith("vixi_krita_") && tool === "click") {
        return { handled: true };
      }
    }

    if (isCalcWindow(window)) {
      const info = await calcInfo(window.pid, window.title, signal);
      if (info) {
        const ref = typeof args.ref === "string" ? args.ref : undefined;
        // Selecting cells via Name Box or direct cell ref (e.g. click "A1")
        if (ref === "vixi_calc_namebox" && (tool === "set_value" || tool === "type")) {
          const range = String(args.value ?? args.text ?? "").trim();
          await calcOp(window.pid, { op: "select", range, windowTitle: window.title }, signal);
          return { handled: true };
        }
        if (tool === "click" && ref && /^[A-Z]{1,3}[1-9]\d*(?::[A-Z]{1,3}[1-9]\d*)?$/.test(ref)) {
          await calcOp(window.pid, { op: "select", range: ref, windowTitle: window.title }, signal);
          return { handled: true };
        }
        // Writing text / formulas into cells (explicitly via vixi_calc_input or unqualified type on sheet)
        if (
          (ref === "vixi_calc_input" && (tool === "set_value" || tool === "type")) ||
          (tool === "type" && !ref)
        ) {
          const text = String(args.value ?? args.text ?? "");
          await calcOp(window.pid, { op: "write_cells", text, windowTitle: window.title }, signal);
          return { handled: true };
        }
        if (ref === "vixi_calc_currency" && tool === "click") {
          await calcOp(
            window.pid,
            { op: "format", kind: "currency", windowTitle: window.title },
            signal,
          );
          return { handled: true };
        }
        if (ref === "vixi_calc_percent" && tool === "click") {
          await calcOp(
            window.pid,
            { op: "format", kind: "percent", windowTitle: window.title },
            signal,
          );
          return { handled: true };
        }
        if (ref === "vixi_calc_bold" && tool === "click") {
          await calcOp(
            window.pid,
            { op: "format", bold: true, autofit: true, windowTitle: window.title },
            signal,
          );
          return { handled: true };
        }
        if (ref === "vixi_calc_sort" && (tool === "set_value" || tool === "type")) {
          const raw = String(args.value ?? args.text ?? "").trim();
          const [col = "A", dir = "desc"] = raw.split(":");
          await calcOp(
            window.pid,
            {
              op: "sort",
              by: col.trim(),
              ascending: /^asc/i.test(dir.trim()),
              windowTitle: window.title,
            },
            signal,
          );
          return { handled: true };
        }
        if (ref === "vixi_calc_chart" && (tool === "set_value" || tool === "type")) {
          const raw = String(args.value ?? args.text ?? "").trim();
          const [rangesPart = "", titlePart = ""] = raw.split("|");
          const ranges = rangesPart
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          await calcOp(
            window.pid,
            { op: "chart", ranges, title: titlePart.trim(), windowTitle: window.title },
            signal,
          );
          return { handled: true };
        }
        if (ref === "vixi_calc_save" && (tool === "set_value" || tool === "type")) {
          const dest = resolveApprovedCalcSavePath(String(args.value ?? args.text ?? ""));
          await calcOp(window.pid, { op: "save", path: dest, windowTitle: window.title }, signal);
          return { handled: true };
        }
        // Standard shortcuts mapped cleanly to UNO (zero focus steal!)
        if (tool === "press") {
          const key = String(args.key ?? "").toLowerCase();
          if (/^(ctrl|cmd)\+shift\+4$/.test(key)) {
            await calcOp(
              window.pid,
              { op: "format", kind: "currency", windowTitle: window.title },
              signal,
            );
            return { handled: true };
          }
          if (/^(ctrl|cmd)\+shift\+5$/.test(key)) {
            await calcOp(
              window.pid,
              { op: "format", kind: "percent", windowTitle: window.title },
              signal,
            );
            return { handled: true };
          }
          if (/^(ctrl|cmd)\+b$/.test(key)) {
            await calcOp(
              window.pid,
              { op: "format", bold: true, windowTitle: window.title },
              signal,
            );
            return { handled: true };
          }
          if (/^(ctrl|cmd)\+s$/.test(key)) {
            await calcOp(window.pid, { op: "save", windowTitle: window.title }, signal);
            return { handled: true };
          }
        }
        if (ref?.startsWith("vixi_calc_") && tool === "click") {
          return { handled: true };
        }
      }
    }
  } catch (error) {
    if (error instanceof PenError) {
      return { handled: true, failure: { code: error.code, message: error.message } };
    }
    return {
      handled: true,
      failure: { code: "failed", message: error instanceof Error ? error.message : String(error) },
    };
  }
  return undefined;
}

/** Bridge-aware draw delivery for Krita (falls back to native Pen when not Krita or bridge absent). */
export async function tryBridgeDraw(
  window: AppWindow,
  strokes: ReadonlyArray<ReadonlyArray<WindowPoint>>,
  moved: (at: WindowPoint) => void,
  signal: AbortSignal,
): Promise<boolean> {
  if (!isKritaWindow(window) || !hasKritaBridge(window.pid)) return false;
  await kritaPaintStrokes(window.pid, window.title, strokes, moved, signal);
  return true;
}
