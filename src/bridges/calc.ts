// Narrowly-scoped persistent UNO bridge client for LibreOffice Calc (Windows & Linux).
// Enables live visible spreadsheet reading & editing with zero cursor movement and zero keyboard steal.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { bundledFile, computerHome } from "../paths.ts";
import { PenError } from "../pen.ts";
import type { AppWindow } from "../windows.ts";

interface CalcBridgeConfig {
  readonly pipe: string;
  readonly python?: string;
  readonly pid?: number;
}

export interface CalcInfo {
  readonly ok: true;
  readonly title: string;
  readonly url: string;
  readonly sheet: string;
  readonly sheets: readonly string[];
  readonly selection: string;
  readonly inputLine: string;
  readonly usedRange: string;
  readonly rows: ReadonlyArray<{ row: number; startCol: string; values: readonly string[] }>;
  readonly charts: ReadonlyArray<{ name: string; title: string }>;
}

export function isCalcWindow(window: Pick<AppWindow, "appId" | "name" | "title">): boolean {
  return (
    /\b(soffice|scalc|libreoffice)\b/i.test(window.name) ||
    /\b(soffice|scalc|libreoffice)\b/i.test(window.appId) ||
    /LibreOffice Calc/i.test(window.title)
  );
}

function findLibreOfficePython(): string | undefined {
  // Never trust an arbitrary python path from metadata files; only allow verified system/LibreOffice locations.
  const candidates = [
    process.platform === "win32"
      ? "C:\\Program Files\\LibreOffice\\program\\python.exe"
      : "/usr/bin/python3",
    process.platform === "win32"
      ? "C:\\Program Files (x86)\\LibreOffice\\program\\python.exe"
      : undefined,
    process.platform === "win32"
      ? NodePath.join(
          NodeOS.homedir(),
          "dev",
          "demo-apps",
          "LibreOffice",
          "SourceDir",
          "LibreOffice",
          "program",
          "python.exe",
        )
      : undefined,
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => NodeFS.existsSync(p));
}

function findBridgeScript(): string | undefined {
  const bundled = bundledFile("vixi_calc_bridge.py");
  if (bundled) return bundled;
  const local = NodePath.resolve(
    NodePath.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
    "../../native/bridges/calc/vixi_calc_bridge.py",
  );
  return NodeFS.existsSync(local) ? local : undefined;
}

export function readCalcBridgeConfig(
  pid?: number,
  home = computerHome(),
): CalcBridgeConfig | undefined {
  if (process.env.VIXI_CALC_UNO_PIPE) {
    return {
      pipe: process.env.VIXI_CALC_UNO_PIPE,
      ...(process.env.VIXI_LIBREOFFICE_PYTHON
        ? { python: process.env.VIXI_LIBREOFFICE_PYTHON }
        : {}),
    };
  }
  const dir = NodePath.join(home, "bridges");
  const candidates = [
    ...(pid !== undefined ? [NodePath.join(dir, `calc-${pid}.json`)] : []),
    NodePath.join(dir, "calc-active.json"),
  ];
  for (const file of candidates) {
    try {
      const raw = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Partial<CalcBridgeConfig>;
      if (typeof raw.pipe === "string" && /^[A-Za-z0-9_.-]+$/.test(raw.pipe)) {
        return {
          pipe: raw.pipe,
          ...(typeof raw.python === "string" ? { python: raw.python } : {}),
          ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
        };
      }
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

interface Pending {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
}

class CalcSession {
  readonly pipe: string;
  private readonly python: string;
  private child: NodeChildProcess.ChildProcess | undefined;
  private starting: Promise<void> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(pipe: string, python: string) {
    this.pipe = pipe;
    this.python = python;
  }

  private async ensureStarted(): Promise<void> {
    if (this.child && !this.child.killed) return;
    if (this.starting) return this.starting;
    const script = findBridgeScript();
    if (!script) throw new PenError("unavailable", "vixi_calc_bridge.py not found");
    this.starting = new Promise<void>((resolve, reject) => {
      const child = NodeChildProcess.spawn(this.python, [script, this.pipe], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let ready = false;
      let buf = "";
      let stderr = "";
      const timer = setTimeout(() => {
        if (!ready) {
          child.kill();
          reject(new PenError("unavailable", `Calc UNO bridge timed out: ${stderr.trim()}`));
        }
      }, 10_000);
      timer.unref();
      const onGone = () => {
        clearTimeout(timer);
        if (this.child === child) this.child = undefined;
        for (const p of this.pending.values()) {
          p.reject(new PenError("unavailable", "Calc UNO bridge exited"));
        }
        this.pending.clear();
        if (!ready) reject(new PenError("unavailable", `Calc UNO bridge failed: ${stderr.trim()}`));
      };
      child.once("exit", onGone);
      child.once("error", onGone);
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => {
        if (stderr.length < 4096) stderr += d;
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        const lines = (buf + chunk).split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!ready && msg.event === "ready") {
            ready = true;
            clearTimeout(timer);
            this.child = child;
            resolve();
            continue;
          }
          if (typeof msg.id === "number") {
            const p = this.pending.get(msg.id);
            if (!p) continue;
            this.pending.delete(msg.id);
            if (msg.ok === false) {
              p.reject(new PenError("failed", String(msg.error ?? "Calc bridge failed")));
            } else {
              p.resolve(msg);
            }
          }
        }
      });
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  async call<T>(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw new PenError("stopped", "stopped");
    await this.ensureStarted();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const onAbort = () => {
        cleanup();
        this.close();
        reject(new PenError("stopped", "stopped"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        cleanup();
        reject(new PenError("unavailable", "Calc UNO call timed out"));
      }, 15_000);
      timer.unref();
      this.pending.set(id, {
        resolve: (v) => {
          cleanup();
          resolve(v as T);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      try {
        this.child?.stdin?.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        cleanup();
        reject(new PenError("unavailable", String(err)));
      }
    });
  }

  close(): void {
    const child = this.child;
    this.child = undefined;
    child?.kill();
  }
}

const sessions = new Map<string, CalcSession>();

function sessionFor(pid?: number, home = computerHome()): CalcSession | undefined {
  const cfg = readCalcBridgeConfig(pid, home);
  if (!cfg) return undefined;
  const python = findLibreOfficePython();
  if (!python) return undefined;
  let sess = sessions.get(cfg.pipe);
  if (!sess) {
    sess = new CalcSession(cfg.pipe, python);
    sessions.set(cfg.pipe, sess);
  }
  return sess;
}

export function closeCalcBridges(): void {
  for (const s of sessions.values()) s.close();
  sessions.clear();
}

export async function calcInfo(
  pid: number,
  windowTitle: string,
  signal?: AbortSignal,
): Promise<CalcInfo | undefined> {
  const sess = sessionFor(pid);
  if (!sess) return undefined;
  try {
    return await sess.call<CalcInfo>({ op: "info", windowTitle }, signal);
  } catch {
    return undefined;
  }
}

export async function calcOp<T = Record<string, unknown>>(
  pid: number,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const sess = sessionFor(pid);
  if (!sess) throw new PenError("unavailable", "LibreOffice Calc UNO bridge is not connected");
  return sess.call<T>(payload, signal);
}

export function formatCalcBridgeSection(info: CalcInfo): string {
  const lines = [
    `[Calc background UNO bridge active — spreadsheet edits run live with zero cursor or keyboard interference]`,
    `Sheet: ${info.sheet} | Selection: ${info.selection} | Used range: ${info.usedRange}`,
  ];
  if (info.rows.length > 0) {
    lines.push("Current cells:");
    for (const r of info.rows.slice(0, 40)) {
      lines.push(`  Row ${r.row} (from ${r.startCol}): ${r.values.join(" | ")}`);
    }
  } else {
    lines.push("Current cells: (empty sheet)");
  }
  if (info.charts.length > 0) {
    lines.push(
      `Charts: ${info.charts.map((c) => `${c.name}${c.title ? ` "${c.title}"` : ""}`).join(", ")}`,
    );
  }
  lines.push(
    `- textbox vixi_calc_namebox "Name Box (set_value to select cell or range, e.g. A1 or B2:B10)" value=${JSON.stringify(info.selection)}`,
    `- textbox vixi_calc_input "Input line (set_value or type text/formulas; tabs move across columns, newlines move down rows)" value=${JSON.stringify(info.inputLine)}`,
    `- button vixi_calc_currency "Format selection as Currency ($#,##0.00)"`,
    `- button vixi_calc_percent "Format selection as Percent (0.0%)"`,
    `- button vixi_calc_bold "Bold selection & autofit columns"`,
    `- textbox vixi_calc_sort "Sort selected range (set_value to e.g. I:desc or I:asc)"`,
    `- textbox vixi_calc_chart "Insert column chart below table (set_value to ranges|title e.g. A1:A9,I1:I9|Q3 Profit by Product)"`,
    `- textbox vixi_calc_save "Save spreadsheet as .ods (set_value to file path e.g. Q3 profit.ods)"`,
  );
  return lines.join("\n");
}
