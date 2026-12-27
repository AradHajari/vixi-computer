// Narrowly-scoped authenticated client for the Vixi Krita pykrita bridge (Windows & Linux).
// Enables live visible painting on Krita's canvas with zero cursor movement and zero keyboard steal.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import type { WindowPoint } from "../overlay.ts";
import { computerHome } from "../paths.ts";
import { PenError } from "../pen.ts";
import { pause } from "../presence.ts";
import type { AppWindow } from "../windows.ts";

interface KritaBridgeFile {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
}

export interface KritaGeom {
  readonly dpr: number;
  readonly window_logical: [number, number, number, number];
  readonly window_physical: [number, number, number, number];
  readonly canvas_in_window: [number, number, number, number];
  readonly doc_in_window: [number, number, number, number];
  readonly doc_size: [number, number];
  readonly zoom: number;
  readonly resolution: number;
}

export interface KritaInfo {
  readonly ok: true;
  readonly pid: number;
  readonly fileName: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly layer: string;
  readonly color: string;
  readonly brushSize: number;
  readonly opacity: number;
  readonly geom: KritaGeom;
}

export function isKritaWindow(window: Pick<AppWindow, "appId" | "name">): boolean {
  return /\bkrita\b/i.test(window.name) || /\bkrita\b/i.test(window.appId);
}

export function readKritaBridge(pid: number, home = computerHome()): KritaBridgeFile | undefined {
  const file = NodePath.join(home, "bridges", `krita-${pid}.json`);
  try {
    const raw = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Partial<KritaBridgeFile>;
    if (
      raw.pid === pid &&
      typeof raw.port === "number" &&
      raw.port > 0 &&
      raw.port < 65536 &&
      typeof raw.token === "string" &&
      raw.token.length >= 32
    ) {
      return { pid: raw.pid, port: raw.port, token: raw.token };
    }
  } catch {
    // Bridge not present for this PID.
  }
  return undefined;
}

export function hasKritaBridge(pid: number, home = computerHome()): boolean {
  return readKritaBridge(pid, home) !== undefined;
}

async function callBridge<T>(
  info: KritaBridgeFile,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new PenError("stopped", "stopped");
  return new Promise<T>((resolve, reject) => {
    const sock = NodeNet.createConnection({ host: "127.0.0.1", port: info.port }, () => {
      sock.write(`${JSON.stringify({ ...payload, token: info.token })}\n`);
    });
    let done = false;
    let buf = "";
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      sock.destroy();
      fn();
    };
    const onAbort = () => finish(() => reject(new PenError("stopped", "stopped")));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => finish(() => reject(new PenError("unavailable", "Krita bridge timed out"))),
      25_000,
    );
    timer.unref();
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx < 0) return;
      try {
        const parsed = JSON.parse(buf.slice(0, idx)) as T & { ok?: boolean; error?: string };
        if (parsed.ok === false) {
          finish(() => reject(new PenError("failed", parsed.error ?? "Krita bridge failed")));
        } else {
          finish(() => resolve(parsed));
        }
      } catch (err) {
        finish(() => reject(new PenError("failed", String(err))));
      }
    });
    sock.on("error", (err) => finish(() => reject(new PenError("unavailable", err.message))));
    sock.on("end", () => {
      if (!done) finish(() => reject(new PenError("unavailable", "Krita bridge closed")));
    });
  });
}

export async function kritaInfo(
  pid: number,
  windowTitle: string,
  signal?: AbortSignal,
  home = computerHome(),
): Promise<KritaInfo | undefined> {
  const bridge = readKritaBridge(pid, home);
  if (!bridge) return undefined;
  try {
    return await callBridge<KritaInfo>(bridge, { op: "info", windowTitle }, signal);
  } catch {
    return undefined;
  }
}

export async function kritaSetColor(
  pid: number,
  color: string,
  windowTitle: string,
  signal?: AbortSignal,
  home = computerHome(),
): Promise<string> {
  const bridge = readKritaBridge(pid, home);
  if (!bridge) throw new PenError("unavailable", "Krita bridge is not running");
  const res = await callBridge<{ ok: true; color: string }>(
    bridge,
    { op: "set_color", color, windowTitle },
    signal,
  );
  return res.color;
}

export async function kritaSetBrush(
  pid: number,
  opts: { size?: number; opacity?: number },
  windowTitle: string,
  signal?: AbortSignal,
  home = computerHome(),
): Promise<{ brushSize: number; opacity: number }> {
  const bridge = readKritaBridge(pid, home);
  if (!bridge) throw new PenError("unavailable", "Krita bridge is not running");
  return callBridge<{ ok: true; brushSize: number; opacity: number }>(
    bridge,
    { op: "set_brush", ...opts, windowTitle },
    signal,
  );
}

export async function kritaSave(
  pid: number,
  windowTitle: string,
  signal?: AbortSignal,
  home = computerHome(),
): Promise<void> {
  const bridge = readKritaBridge(pid, home);
  if (!bridge) throw new PenError("unavailable", "Krita bridge is not running");
  await callBridge(bridge, { op: "save", windowTitle }, signal);
}

/**
 * Paint strokes on Krita's live canvas in the background (zero cursor move, zero focus steal),
 * batching strokes per projection refresh so large multi-stroke layers finish quickly while
 * smoothly animating Vixi's overlay cursor across the canvas.
 */
export async function kritaPaintStrokes(
  pid: number,
  windowTitle: string,
  strokes: ReadonlyArray<ReadonlyArray<WindowPoint>>,
  moved: (at: WindowPoint) => void,
  signal: AbortSignal,
  home = computerHome(),
): Promise<void> {
  const bridge = readKritaBridge(pid, home);
  if (!bridge) throw new PenError("unavailable", "Krita bridge is not running");
  const valid = strokes.filter((s) => s.length >= 2);
  if (valid.length === 0) return;
  const CHUNK = 16;
  for (let start = 0; start < valid.length; start += CHUNK) {
    if (signal.aborted) throw new PenError("stopped", "stopped");
    const chunk = valid.slice(start, start + CHUNK);
    const flats = chunk.map((s) => s.flatMap((p) => [p.x, p.y]));
    moved(chunk[0]![0]!);
    const painting = callBridge(
      bridge,
      { op: "paint_strokes", strokes: flats, windowTitle },
      signal,
    );
    // Smoothly glide Vixi's overlay cursor across the chunk's stroke paths while Krita paints them.
    for (const s of chunk) {
      if (signal.aborted) break;
      moved(s[0]!);
      moved(s[Math.floor(s.length / 2)]!);
      moved(s[s.length - 1]!);
      await pause(8, signal).catch(() => undefined);
    }
    await painting;
    const lastStroke = chunk[chunk.length - 1]!;
    moved(lastStroke[lastStroke.length - 1]!);
  }
}

export function formatKritaBridgeSection(
  info: KritaInfo,
  shotWidth?: number,
  shotHeight?: number,
  boundsWidth?: number,
  boundsHeight?: number,
): string {
  const [dx, dy, dw, dh] = info.geom.doc_in_window;
  const sx = shotWidth && boundsWidth ? shotWidth / boundsWidth : 1;
  const sy = shotHeight && boundsHeight ? shotHeight / boundsHeight : 1;
  const x1 = Math.round(dx * sx);
  const y1 = Math.round(dy * sy);
  const x2 = Math.round((dx + dw) * sx);
  const y2 = Math.round((dy + dh) * sy);
  return [
    `[Krita background bridge active — painting runs with zero cursor or keyboard interference]`,
    `Canvas image bounds in screenshot pixels: x=${x1}..${x2}, y=${y1}..${y2} (document ${info.width}x${info.height}, layer "${info.layer}")`,
    `Current color: ${info.color} | Brush size: ${Math.round(info.brushSize * 10) / 10} px | Opacity: ${Math.round(info.opacity * 100)}%`,
    `- textbox vixi_krita_color "Specific Color Selector hex" value=${JSON.stringify(info.color)}`,
    `- textbox vixi_krita_size "Brush size px" value=${JSON.stringify(String(Math.round(info.brushSize * 10) / 10))}`,
    `- textbox vixi_krita_opacity "Brush opacity (0.01 to 1.0)" value=${JSON.stringify(String(Math.round(info.opacity * 100) / 100))}`,
    `- button vixi_krita_save "Save"`,
  ].join("\n");
}
