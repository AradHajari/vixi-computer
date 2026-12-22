// The 8 computer_* tools on top of cua-driver, leases, policy, overlay and consent.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import {
  drawStroke,
  failedStepIndex,
  isBackgroundUnavailable,
  resample,
  sampleBezier,
  type Point,
} from "./canvas.ts";
import { ConsentStore, healthFromDriver, setupActions, setupOutcome } from "./consent.ts";
import { isDriverToolAllowed } from "./driver/allowlist.ts";
import { DriverTransportError, type Driver, type DriverResult } from "./driver/mcpStdio.ts";
import {
  ForegroundGate,
  LeaseTable,
  UserActiveError,
  leaseKey,
  type ForegroundHooks,
} from "./leases.ts";
import { noopOverlay, type ComputerOverlay } from "./overlay.ts";
import {
  ObservationLog,
  isBlockedApp,
  isProtectedApp,
  isTextInputStep,
  targetsSecureField,
  wrapScreenText,
} from "./policy.ts";
import type {
  CallerContext,
  ComputerApp,
  ComputerToolName,
  ErrorCode,
  HealthReport,
  StreamFrame,
  ToolOutcome,
} from "./protocol.ts";
import { redactSecrets } from "./redact.ts";
import { StreamHub, frameHash, type CapturedFrame } from "./stream.ts";
import { STEP_TOOL_SET, validateToolArgs } from "./tools.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const MAX_STEPS = 25;
const HEALTH_OK_TTL_MS = 60_000;
const MAX_WINDOW_CACHE = 512;

// Step args that could redirect a run_steps item to another app/window or bypass the foreground gate.
const STRIPPED_STEP_ARGS = new Set([
  "app",
  "window",
  "pid",
  "window_id",
  "target",
  "scope",
  "delivery_mode",
  "session",
  "foreground_fallback",
]);

function sanitizeStepArgs(raw: Args | undefined): Args {
  if (!raw) return {};
  const out: Args = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!STRIPPED_STEP_ARGS.has(key)) out[key] = value;
  }
  return out;
}

/** Allowlist and redact structured step results so raw screen text cannot bypass redaction. */
function sanitizeStepResults(raw: unknown): unknown {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    if (typeof entry !== "object" || entry === null) return entry;
    const e = entry as Record<string, unknown>;
    return {
      ...(typeof e.index === "number" ? { index: e.index } : {}),
      ...(typeof e.tool === "string" ? { tool: e.tool } : {}),
      ...(typeof e.ok === "boolean" ? { ok: e.ok } : {}),
      ...(typeof e.code === "string" ? { code: e.code } : {}),
      ...(typeof e.message === "string" ? { message: redactSecrets(e.message) } : {}),
    };
  });
}

interface WindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface CachedElement {
  readonly token: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly label: string;
  readonly role: string;
}

interface WindowElementCache {
  readonly byToken: Map<string, CachedElement>;
  readonly elements: CachedElement[];
  shotWidth?: number;
  shotHeight?: number;
}

interface ResolvedCursorAim {
  readonly x?: number;
  readonly y?: number;
  readonly toX?: number;
  readonly toY?: number;
  readonly action: string;
  readonly label: string;
  readonly dir?: "up" | "down";
  readonly live?: boolean;
  readonly durationMs?: number;
}

interface Target {
  readonly appId: string;
  readonly name: string;
  readonly pid?: number;
  readonly windowId?: number;
  readonly bounds?: WindowBounds;
  readonly isOnScreen?: boolean;
}

type Args = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : undefined);
const int = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : undefined;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const err = (code: ErrorCode, message: string): ToolOutcome => ({
  status: "error",
  code,
  message: redactSecrets(message),
});

export function cursorLabel(caller: CallerContext): string {
  return caller.label ?? `agent-${caller.threadId.slice(0, 6)}`;
}

function safeCursorName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (
    /(^|\s)(sk-|pk_|ghp_|xox[bap]-|eyJ)[\w-]{8,}/.test(cleaned) ||
    /(^|\s)[A-Za-z0-9_+/=-]{28,}(\s|$)/.test(cleaned)
  ) {
    return "";
  }
  return cleaned.length > 36 ? `${cleaned.slice(0, 35).trimEnd()}…` : cleaned;
}

function formatStepNote(
  step: { tool?: string; args?: Args } | undefined,
  elementName?: string,
): { label: string; dir?: "up" | "down" } {
  const name = safeCursorName(elementName ?? step?.args?.name);
  switch (step?.tool) {
    case "click":
      return { label: name ? `Clicking ${name}` : "Clicking" };
    case "double_click":
      return { label: name ? `Double-clicking ${name}` : "Double-clicking" };
    case "right_click":
      return { label: name ? `Right-clicking ${name}` : "Right-clicking" };
    case "type_text":
    case "set_value":
      return { label: name ? `Typing in ${name}` : "Typing" };
    case "press_key": {
      const key = str(step.args?.key) ?? "";
      return { label: [...key].length > 1 ? `Pressing ${safeCursorName(key)}` : "Pressing key" };
    }
    case "hotkey": {
      const keys = Array.isArray(step.args?.keys)
        ? (step.args.keys as unknown[]).filter((k): k is string => typeof k === "string")
        : [];
      const combo = keys.length > 0 ? safeCursorName(keys.join("+")) : "";
      return { label: combo ? `Pressing ${combo}` : "Pressing shortcut" };
    }
    case "scroll": {
      const rawDir = (str(step.args?.direction) ?? "").toLowerCase();
      const dy = num(step.args?.dy) ?? 0;
      const isUp = rawDir === "up" || (!rawDir && dy > 0);
      return { label: isUp ? "Scrolling up" : "Scrolling down", dir: isUp ? "up" : "down" };
    }
    case "drag":
      return { label: name ? `Dragging ${name}` : "Dragging" };
    case "move_cursor":
      return { label: name ? `Hovering ${name}` : "Moving cursor" };
    case "invoke_menu": {
      const path = Array.isArray(step.args?.path)
        ? (step.args.path as unknown[]).filter((p): p is string => typeof p === "string")
        : [];
      const label = safeCursorName(path.join(" › "));
      return { label: label ? `Menu ${label}` : "Opening menu" };
    }
    case "draw":
      return { label: "Drawing" };
    default:
      return { label: "Working" };
  }
}

function parseBounds(raw: unknown): WindowBounds | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const x = num(r.x);
  const y = num(r.y);
  const width = num(r.width ?? r.w);
  const height = num(r.height ?? r.h);
  if (x === undefined || y === undefined || !width || !height || width < 2 || height < 2) {
    return undefined;
  }
  return { x, y, width, height };
}

function extractElements(rawElements: unknown, winBounds?: WindowBounds): CachedElement[] {
  if (!Array.isArray(rawElements)) return [];
  const out: CachedElement[] = [];
  for (const item of rawElements) {
    if (typeof item !== "object" || item === null) continue;
    const e = item as Record<string, unknown>;
    const token = str(e.element_token);
    const frame = parseBounds(e.frame ?? e.bounds);
    if (!token || !frame) continue;
    const rawCx = frame.x + frame.width / 2;
    const rawCy = frame.y + frame.height / 2;
    let x = rawCx;
    let y = rawCy;
    if (winBounds) {
      // cua-driver reports AX element frames in screen points; convert to window-local points.
      x = rawCx - winBounds.x;
      y = rawCy - winBounds.y;
      x = Math.min(Math.max(x, 2), winBounds.width - 2);
      y = Math.min(Math.max(y, 2), winBounds.height - 2);
    }
    out.push({
      token,
      x: Math.round(x),
      y: Math.round(y),
      w: frame.width,
      h: frame.height,
      label: str(e.label) ?? str(e.title) ?? str(e.description) ?? "",
      role: str(e.role) ?? "",
    });
  }
  return out;
}

function treeMarkdownOrText(data: Args, fallbackText: string): string {
  const md = str(data.tree_markdown);
  if (md) return md;
  const obs = data.observation as Args | undefined;
  const obsMd = obs ? str(obs.tree_markdown) : undefined;
  if (obsMd) return obsMd;
  return fallbackText;
}

function isWindowNeverRead(result: DriverResult): boolean {
  if (!result.isError && failedStepIndex(result) === undefined) return false;
  return /\bwindow_never_read\b|No screenshot of window \d+ in this session/i.test(result.text);
}

export function imageSize(b64: string): { width: number; height: number } {
  const buf = Buffer.from(b64.slice(0, 8192), "base64");
  if (buf.length >= 24 && buf.toString("latin1", 1, 4) === "PNG") {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1]!;
      offset += 2;
      if (
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      )
        continue;
      const length = buf.readUInt16BE(offset);
      if (length < 2 || offset + length > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) };
      }
      offset += length;
    }
  }
  return { width: 0, height: 0 };
}

/** Fail closed (return 0 ms idle) when idle time cannot be determined so foreground fallback never barges in. */
async function macIdleMs(): Promise<number> {
  if (process.platform !== "darwin") return 0;
  try {
    const { stdout } = await execFile("ioreg", ["-c", "IOHIDSystem", "-d", "4"], {
      timeout: 2000,
    });
    const match = /"HIDIdleTime" = (\d+)/.exec(stdout);
    return match ? Number(match[1]) / 1e6 : 0;
  } catch {
    return 0;
  }
}

interface RawWindow {
  window_id?: number;
  id?: number;
  pid?: number;
  owner_pid?: number;
  title?: string;
  name?: string;
  app_name?: string;
  owner_name?: string;
  bundle_id?: string;
  kind?: string;
  layer?: number;
  bounds?: { x?: number; y?: number; width?: number; height?: number };
  is_on_screen?: boolean;
  on_current_space?: boolean;
}

interface RawApp {
  name?: string;
  bundle_id?: string;
  pid?: number;
  running?: boolean;
  active?: boolean;
}

export interface EngineOptions {
  readonly driver: () => Promise<Driver>;
  readonly consent: ConsentStore;
  readonly overlay?: ComputerOverlay;
  readonly platform?: HealthReport["platform"];
  readonly now?: () => number;
  readonly foreground?: Partial<ForegroundHooks>;
  readonly streamScheduler?: ConstructorParameters<typeof StreamHub>[0]["scheduler"];
}

export class ComputerEngine {
  readonly stream: StreamHub;
  readonly leases: LeaseTable;
  readonly observations: ObservationLog;
  private readonly consent: ConsentStore;
  private readonly overlay: ComputerOverlay;
  private readonly getDriver: () => Promise<Driver>;
  private readonly platform: HealthReport["platform"];
  private readonly gate: ForegroundGate;
  private readonly controllers = new Map<string, Set<AbortController>>();
  private readonly stopGen = new Map<string, number>();
  private globalStopGen = 0;
  private readonly penDown = new Map<string, Target>();
  private readonly cursors = new Map<number, NonNullable<StreamFrame["cursor"]>>();
  private readonly windows = new Map<number, Target>();
  private readonly elementCoords = new Map<number, WindowElementCache>();
  private readonly attachedWindows = new Map<number, string>();
  private cursorSeq = 0;
  private healthyUntil = 0;
  private readonly now: () => number;

  constructor(options: EngineOptions) {
    this.getDriver = options.driver;
    this.consent = options.consent;
    this.overlay = options.overlay ?? noopOverlay();
    this.platform = options.platform ?? (process.platform as HealthReport["platform"]);
    this.now = options.now ?? Date.now;
    this.leases = new LeaseTable({ now: this.now });
    this.observations = new ObservationLog({ now: this.now });

    const system: CallerContext = { threadId: "system", label: "vixi" };
    this.overlay.onAction((event) => {
      if (event.event === "disconnected") {
        // Helper crashed/exited: invalidate attachment tracking so the next action re-attaches cleanly.
        this.attachedWindows.clear();
        return;
      }
      if (event.event === "window_closed") {
        this.attachedWindows.delete(event.windowId);
        this.elementCoords.delete(event.windowId);
        return;
      }
      if (event.action === "handoff_continue") {
        this.overlay.handoff?.({ windowId: event.windowId, open: false });
        return;
      }
      const targetThread = event.threadId ?? this.attachedWindows.get(event.windowId);
      const known = this.windows.get(event.windowId);
      void this.stop(targetThread).then(() => {
        // Only bring the window forward when the user explicitly clicked "Take control".
        if (event.action === "take_control" && known?.pid !== undefined) {
          return this.drive(system, "bring_to_front", { pid: known.pid }).catch(() => undefined);
        }
        return undefined;
      });
    });

    this.gate = new ForegroundGate({
      idleMs: options.foreground?.idleMs ?? macIdleMs,
      wait: options.foreground?.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      frontmost:
        options.foreground?.frontmost ??
        (async () => {
          const r = await this.drive(system, "list_apps", {});
          const apps = (r.data.apps ?? []) as RawApp[];
          const active = apps.find((a) => a.active && (a.pid ?? 0) > 0);
          return active?.pid !== undefined ? String(active.pid) : undefined;
        }),
      restore:
        options.foreground?.restore ??
        (async (appPid) => {
          const pid = Number(appPid);
          if (!Number.isInteger(pid) || pid <= 0) return;
          await this.drive(system, "bring_to_front", { pid });
        }),
    });

    this.stream = new StreamHub({
      capture: (windowId) => this.captureWindow(windowId),
      cursorFor: (windowId) => this.cursors.get(windowId),
      ...(options.streamScheduler ? { scheduler: options.streamScheduler } : {}),
      now: this.now,
    });
  }

  private captureStopEpoch(threadId: string) {
    return {
      global: this.globalStopGen,
      thread: this.stopGen.get(threadId) ?? 0,
    };
  }

  private assertNotStopped(threadId: string, epoch: { global: number; thread: number }): void {
    if (this.globalStopGen !== epoch.global || (this.stopGen.get(threadId) ?? 0) !== epoch.thread) {
      throw new DriverTransportError("aborted", "stopped by the user");
    }
  }

  async health(signal?: AbortSignal): Promise<HealthReport> {
    let driver: Driver;
    try {
      driver = await this.getDriver();
    } catch {
      return withActions({ platform: this.platform, ok: false, missing: ["driver"] });
    }
    try {
      const r = await driver.call("health_report", {}, signal ? { signal } : undefined);
      if (r.isError) {
        return withActions({ platform: this.platform, ok: false, missing: ["driver"] });
      }
      const report = withActions(healthFromDriver(r.data, this.platform));
      this.healthyUntil = report.ok ? this.now() + HEALTH_OK_TTL_MS : 0;
      return report;
    } catch (error) {
      if (error instanceof DriverTransportError && error.code === "aborted") throw error;
      return withActions({ platform: this.platform, ok: false, missing: ["driver"] });
    }
  }

  private async setupGate(caller: CallerContext): Promise<ToolOutcome | undefined> {
    if (this.now() < this.healthyUntil) return undefined;
    const controller = this.registerController(caller.threadId);
    try {
      return setupOutcome(this.consent.device, await this.health(controller.signal));
    } finally {
      this.unregisterController(caller.threadId, controller);
    }
  }

  async call(name: ComputerToolName, args: Args, caller: CallerContext): Promise<ToolOutcome> {
    const validationError = validateToolArgs(name, args);
    if (validationError) return err("invalid", validationError);

    const epoch = this.captureStopEpoch(caller.threadId);
    try {
      if (name === "computer_session") return await this.session(args, caller);
      if (name === "computer_handoff") return this.handoff(args, caller);
      const setup = await this.setupGate(caller);
      this.assertNotStopped(caller.threadId, epoch);
      if (setup) return setup;
      switch (name) {
        case "computer_list":
          return await this.list(args, caller, epoch);
        case "computer_observe":
          return await this.observe(args, caller, epoch);
        case "computer_act":
          return await this.act(args, caller, epoch);
        case "computer_draw":
          return await this.draw(args, caller, epoch);
        case "computer_app":
          return await this.app(args, caller, epoch);
        case "computer_clipboard":
          return await this.clipboard(args, caller, epoch);
      }
    } catch (error) {
      if (error instanceof UserActiveError) return err("user_active", error.message);
      if (error instanceof DriverTransportError && error.code === "aborted")
        return err("stopped", "stopped by the user");
      return err("driver_error", error instanceof Error ? error.message : String(error));
    }
    return err("invalid", `unknown tool ${String(name)}`);
  }

  private registerController(threadId: string): AbortController {
    const controller = new AbortController();
    let set = this.controllers.get(threadId);
    if (!set) this.controllers.set(threadId, (set = new Set()));
    set.add(controller);
    return controller;
  }

  private unregisterController(threadId: string, controller: AbortController): void {
    const set = this.controllers.get(threadId);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) this.controllers.delete(threadId);
  }

  private async drive(
    caller: CallerContext,
    tool: string,
    args: Args,
    fullScreen = false,
  ): Promise<DriverResult> {
    if (!isDriverToolAllowed(tool, { fullScreenConsented: fullScreen })) {
      throw new Error(`${tool} is not available to agents`);
    }
    const driver = await this.getDriver();
    const controller = this.registerController(caller.threadId);
    try {
      const withSession =
        tool === "health_report" ? args : { ...args, session: cursorLabel(caller) };
      return await driver.call(tool, withSession, { signal: controller.signal });
    } finally {
      this.unregisterController(caller.threadId, controller);
    }
  }

  private async listing(caller: CallerContext): Promise<ComputerApp[]> {
    const [appsResult, windowsResult] = await Promise.all([
      this.drive(caller, "list_apps", {}),
      this.drive(caller, "list_windows", {}),
    ]);
    const rawApps = ((appsResult.data.apps ?? []) as RawApp[]).filter(
      (a) => a.running !== false && (a.pid ?? 0) > 0,
    );
    const rawWindows = ((windowsResult.data.windows ?? []) as RawWindow[])
      .filter((w) => w.kind !== "window_sharing_indicator")
      // Prefer normal layer-0 titled main windows (larger area first) over untitled helper strips.
      .sort((a, b) => {
        const layerDiff = (a.layer ?? 0) - (b.layer ?? 0);
        if (layerDiff !== 0) return layerDiff;
        const aTitled = (a.title ?? a.name ?? "").trim().length > 0 ? 0 : 1;
        const bTitled = (b.title ?? b.name ?? "").trim().length > 0 ? 0 : 1;
        if (aTitled !== bTitled) return aTitled - bTitled;
        const aArea = (a.bounds?.width ?? 0) * (a.bounds?.height ?? 0);
        const bArea = (b.bounds?.width ?? 0) * (b.bounds?.height ?? 0);
        return bArea - aArea;
      });
    const apps = new Map<
      number,
      {
        appId: string;
        name: string;
        pid: number;
        windows: Array<{ windowId: number; title: string }>;
      }
    >();
    for (const a of rawApps) {
      const name = a.name ?? a.bundle_id ?? `pid ${a.pid}`;
      apps.set(a.pid!, { appId: a.bundle_id ?? name, name, pid: a.pid!, windows: [] });
    }
    // Rebuild window cache cleanly from the fresh listing so closed windows are evicted.
    if (this.windows.size > MAX_WINDOW_CACHE) this.windows.clear();
    const seenIds = new Set<number>();
    for (const w of rawWindows) {
      const windowId = w.window_id ?? w.id;
      const pid = w.pid ?? w.owner_pid;
      if (windowId === undefined || pid === undefined) continue;
      let app = apps.get(pid);
      if (!app) {
        const name = w.app_name ?? w.owner_name ?? `pid ${pid}`;
        app = { appId: w.bundle_id ?? name, name, pid, windows: [] };
        apps.set(pid, app);
      }
      app.windows.push({ windowId, title: redactSecrets(w.title ?? w.name ?? "") });
      seenIds.add(windowId);
      const bounds = parseBounds(w.bounds);
      const isOnScreen = w.is_on_screen === true || w.on_current_space === true;
      this.windows.set(windowId, {
        appId: app.appId,
        name: app.name,
        pid,
        windowId,
        ...(bounds ? { bounds } : {}),
        isOnScreen,
      });
    }
    for (const wid of this.windows.keys()) {
      if (!seenIds.has(wid)) {
        this.windows.delete(wid);
        this.cursors.delete(wid);
        this.elementCoords.delete(wid);
      }
    }
    return [...apps.values()].filter((a) => !isBlockedApp(a));
  }

  private async resolve(args: Args, caller: CallerContext): Promise<Target | ToolOutcome> {
    const windowId = int(args.window_id ?? args.windowId);
    const rawApp = str(args.app ?? args.appId);
    const app = rawApp?.toLowerCase();
    const apps = await this.listing(caller);
    const matchesApp = (a: ComputerApp) =>
      !app || a.appId.toLowerCase() === app || a.name.toLowerCase() === app;

    if (windowId !== undefined) {
      // Explicit window_id MUST match an existing window (and the named app, if also provided).
      const owner = apps.find(
        (a) => matchesApp(a) && a.windows.some((w) => w.windowId === windowId),
      );
      if (!owner) {
        if (app && isBlockedApp({ appId: app })) {
          return { status: "blocked", message: `${rawApp} can never be operated by an agent` };
        }
        return {
          status: "not_found",
          message: `no running window ${windowId}${rawApp ? ` for ${rawApp}` : ""}: call computer_list`,
        };
      }
      const cached = this.windows.get(windowId);
      return {
        appId: owner.appId,
        name: owner.name,
        ...(owner.pid !== undefined ? { pid: owner.pid } : {}),
        windowId,
        ...(cached?.bounds ? { bounds: cached.bounds } : {}),
        ...(cached?.isOnScreen !== undefined ? { isOnScreen: cached.isOnScreen } : {}),
      };
    }

    const match = apps.find((a) => matchesApp(a));
    if (!match) {
      if (app && isBlockedApp({ appId: app })) {
        return { status: "blocked", message: `${rawApp} can never be operated by an agent` };
      }
      return {
        status: "not_found",
        message: `no running app matches ${String(rawApp)}: call computer_list`,
      };
    }
    const win = match.windows[0];
    const cached = win ? this.windows.get(win.windowId) : undefined;
    return {
      appId: match.appId,
      name: match.name,
      ...(match.pid !== undefined ? { pid: match.pid } : {}),
      ...(win ? { windowId: win.windowId } : {}),
      ...(cached?.bounds ? { bounds: cached.bounds } : {}),
      ...(cached?.isOnScreen !== undefined ? { isOnScreen: cached.isOnScreen } : {}),
    };
  }

  /** blocked → consent (bound to operation) → (writes) lease. undefined when allowed. */
  private gateTarget(
    target: Target,
    caller: CallerContext,
    operation: string,
    write: boolean,
  ): ToolOutcome | undefined {
    if (isBlockedApp(target)) {
      return { status: "blocked", message: `${target.name} can never be operated by an agent` };
    }
    const consent = this.consent.check({
      threadId: caller.threadId,
      appId: target.appId,
      appName: target.name,
      ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
      operation,
      reason: isProtectedApp(target) ? "protected_app" : "control_app",
      ...(caller.autoApprove !== undefined ? { autoApprove: caller.autoApprove } : {}),
    });
    if (consent) return consent;
    if (!write) return undefined;
    const lease = this.leases.acquire(leaseKey(target.appId, target.windowId), caller.threadId);
    if (!lease.ok) {
      return err(
        "lease_busy",
        `another agent (${lease.holder}) is using this window; pick another window or try later`,
      );
    }
    return undefined;
  }

  private windowArgs(target: Target): Args {
    return {
      ...(target.pid !== undefined ? { pid: target.pid } : {}),
      ...(target.windowId !== undefined ? { window_id: target.windowId } : {}),
    };
  }

  /**
   * Attach the non-activating, Space-bound, z-ordered overlay to the target window.
   * Never calls `bring_to_front` and never steals the user's window or keyboard focus.
   */
  private attachOverlayOnce(caller: CallerContext, target: Target, note?: string): void {
    if (target.windowId === undefined) return;
    if (this.attachedWindows.get(target.windowId) !== caller.threadId) {
      this.attachedWindows.set(target.windowId, caller.threadId);
      this.overlay.attach({
        windowId: target.windowId,
        app: target.name,
        ...(note ? { note } : {}),
        threadId: caller.threadId,
      });
    } else if (note) {
      this.overlay.note({ windowId: target.windowId, note });
    }
  }

  private recordElementsFromResult(target: Target, data: Args, image?: { data: string }): void {
    if (target.windowId === undefined) return;
    const rawElements = data.elements ?? (data.observation as Args | undefined)?.elements;
    let cache = this.elementCoords.get(target.windowId);
    if (Array.isArray(rawElements) && rawElements.length > 0) {
      const parsed = extractElements(rawElements, target.bounds);
      const byToken = new Map<string, CachedElement>();
      for (const el of parsed) byToken.set(el.token, el);
      cache = {
        byToken,
        elements: parsed,
        ...(cache?.shotWidth !== undefined ? { shotWidth: cache.shotWidth } : {}),
        ...(cache?.shotHeight !== undefined ? { shotHeight: cache.shotHeight } : {}),
      };
      this.elementCoords.set(target.windowId, cache);
    }
    if (image?.data) {
      const sz = imageSize(image.data);
      if (sz.width > 0 && sz.height > 0) {
        if (!cache) {
          cache = { byToken: new Map(), elements: [] };
          this.elementCoords.set(target.windowId, cache);
        }
        cache.shotWidth = sz.width;
        cache.shotHeight = sz.height;
      }
    }
  }

  private scaleShotPoint(target: Target, px: number, py: number): { x: number; y: number } {
    const bounds = target.bounds;
    const cache =
      target.windowId !== undefined ? this.elementCoords.get(target.windowId) : undefined;
    if (
      bounds &&
      cache?.shotWidth &&
      cache?.shotHeight &&
      cache.shotWidth > 0 &&
      cache.shotHeight > 0
    ) {
      return {
        x: Math.round((px * bounds.width) / cache.shotWidth),
        y: Math.round((py * bounds.height) / cache.shotHeight),
      };
    }
    return { x: Math.round(px), y: Math.round(py) };
  }

  private resolveStepCursor(
    target: Target,
    step: { tool?: string; args?: Args } | undefined,
  ): ResolvedCursorAim {
    const cache =
      target.windowId !== undefined ? this.elementCoords.get(target.windowId) : undefined;
    let found: CachedElement | undefined;
    const token = str(step?.args?.element_token);
    if (token && cache) {
      found = cache.byToken.get(token);
    }
    if (!found && cache) {
      const name = str(step?.args?.name)?.toLowerCase();
      const role = str(step?.args?.role)?.toLowerCase();
      if (name || role) {
        found = cache.elements.find(
          (e) =>
            (!role || e.role.toLowerCase() === role) &&
            (!name || e.label.toLowerCase() === name || e.label.toLowerCase().includes(name)),
        );
      }
    }

    const note = formatStepNote(step, found?.label);
    const action = step?.tool ?? "move";
    const isPointerTool =
      action === "click" ||
      action === "double_click" ||
      action === "right_click" ||
      action === "drag" ||
      action === "move_cursor" ||
      action === "type_text" ||
      action === "set_value";

    let x: number | undefined;
    let y: number | undefined;
    let toX: number | undefined;
    let toY: number | undefined;

    const rawX = num(step?.args?.x) ?? num(step?.args?.from_x);
    const rawY = num(step?.args?.y) ?? num(step?.args?.from_y);
    if (rawX !== undefined && rawY !== undefined) {
      const scaled = this.scaleShotPoint(target, rawX, rawY);
      x = scaled.x;
      y = scaled.y;
    } else if (found) {
      x = found.x;
      y = found.y;
    }

    const rawToX = num(step?.args?.to_x);
    const rawToY = num(step?.args?.to_y);
    if (rawToX !== undefined && rawToY !== undefined) {
      const scaled = this.scaleShotPoint(target, rawToX, rawToY);
      toX = scaled.x;
      toY = scaled.y;
    }

    // Type/scroll/key actions rest in the corner with status pill (like vixi-chrome), unless pointer tool.
    return {
      ...(isPointerTool && x !== undefined && y !== undefined ? { x, y } : {}),
      ...(isPointerTool && toX !== undefined && toY !== undefined ? { toX, toY } : {}),
      action,
      label: note.label,
      ...(note.dir ? { dir: note.dir } : {}),
    };
  }

  private emitResolvedCursor(target: Target, aim: ResolvedCursorAim): number {
    if (target.windowId === undefined) return 0;
    const prev = this.cursors.get(target.windowId);
    const dist =
      aim.x !== undefined && aim.y !== undefined && prev?.x !== undefined && prev?.y !== undefined
        ? Math.hypot(aim.x - prev.x, aim.y - prev.y)
        : 220;

    this.overlay.cursor({
      windowId: target.windowId,
      ...(aim.x !== undefined ? { x: aim.x } : {}),
      ...(aim.y !== undefined ? { y: aim.y } : {}),
      ...(aim.toX !== undefined ? { toX: aim.toX } : {}),
      ...(aim.toY !== undefined ? { toY: aim.toY } : {}),
      action: aim.action,
      label: aim.label,
      ...(aim.dir ? { dir: aim.dir } : {}),
      ...(aim.live ? { live: true } : {}),
      ...(aim.durationMs !== undefined ? { durationMs: aim.durationMs } : {}),
    });

    this.cursorSeq++;
    this.cursors.set(target.windowId, {
      ...(aim.x !== undefined ? { x: aim.x } : prev?.x !== undefined ? { x: prev.x } : {}),
      ...(aim.y !== undefined ? { y: aim.y } : prev?.y !== undefined ? { y: prev.y } : {}),
      ...(aim.toX !== undefined ? { toX: aim.toX } : {}),
      ...(aim.toY !== undefined ? { toY: aim.toY } : {}),
      ...(target.bounds ? { winWidth: target.bounds.width, winHeight: target.bounds.height } : {}),
      label: aim.label,
      action: aim.action,
      ...(aim.dir ? { dir: aim.dir } : {}),
      ...(aim.live ? { live: true } : {}),
      seq: this.cursorSeq,
    });
    this.stream.bump(target.windowId);

    if (aim.x === undefined || aim.y === undefined || aim.live) return 0;
    // Matches VixiOverlay.swift glideDuration(from:to:) so actions fire at the exact arrival moment.
    return Math.round(Math.min(420, Math.max(240, 240 + dist * 0.35)));
  }

  private async sleepAbortable(
    ms: number,
    threadId: string,
    epoch: { global: number; thread: number },
  ): Promise<void> {
    if (ms <= 0) return;
    const controller = this.registerController(threadId);
    try {
      await new Promise<void>((resolve, reject) => {
        if (controller.signal.aborted) {
          reject(new DriverTransportError("aborted", "stopped by the user"));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DriverTransportError("aborted", "stopped by the user"));
        };
        const timer = setTimeout(() => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      this.unregisterController(threadId, controller);
    }
    this.assertNotStopped(threadId, epoch);
  }

  private detachThreadOverlays(threadId?: string): void {
    for (const [windowId, ownerThread] of this.attachedWindows) {
      if (threadId === undefined || ownerThread === threadId) {
        this.attachedWindows.delete(windowId);
        this.overlay.detach(windowId);
      }
    }
  }

  private async list(
    args: Args,
    caller: CallerContext,
    epoch: { global: number; thread: number },
  ): Promise<ToolOutcome> {
    const filter = str(args.app ?? args.appId)?.toLowerCase();
    const apps = (await this.listing(caller)).filter(
      (a) => !filter || a.appId.toLowerCase() === filter || a.name.toLowerCase().includes(filter),
    );
    this.assertNotStopped(caller.threadId, epoch);
    return { status: "ok", result: { computer: this.consent.device, apps } };
  }

  private screenshotArgs(args: Args): Args {
    if (args.screenshot === false) return {};
    const maxDim = int(args.max_dimension);
    if (args.high_res === true) {
      return {
        screenshot_format: "png",
        ...(maxDim !== undefined && maxDim > 0 ? { max_dimension: maxDim } : {}),
      };
    }
    return {
      screenshot_format: "jpeg",
      screenshot_quality: 75,
      max_dimension: maxDim !== undefined && maxDim > 0 ? maxDim : 1280,
    };
  }

  private async observe(
    args: Args,
    caller: CallerContext,
    epoch: { global: number; thread: number },
  ): Promise<ToolOutcome> {
    if (args.full_screen === true) {
      const consent = this.consent.check({
        threadId: caller.threadId,
        appId: "desktop",
        operation: "full_screen",
        reason: "full_screen",
        ...(caller.autoApprove !== undefined ? { autoApprove: caller.autoApprove } : {}),
      });
      if (consent) return consent;
      const r = await this.drive(caller, "get_desktop_state", this.screenshotArgs(args), true);
      this.assertNotStopped(caller.threadId, epoch);
      if (r.isError) return err("driver_error", r.text);
      this.consent.audit({ type: "observe", threadId: caller.threadId, appId: "desktop" });
      return {
        status: "ok",
        result: {
          screen_text: wrapScreenText(r.text),
          ...(r.image ? { screenshot: r.image } : {}),
        },
      };
    }
    const target = await this.resolve(args, caller);
    this.assertNotStopped(caller.threadId, epoch);
    if ("status" in target) return target;
    const blocked = this.gateTarget(target, caller, "observe", false);
    if (blocked) return blocked;
    if (
      target.windowId !== undefined &&
      this.attachedWindows.get(target.windowId) === caller.threadId
    ) {
      this.overlay.note({ windowId: target.windowId, note: "Inspecting window" });
      this.emitResolvedCursor(target, { action: "move", label: "Inspecting window" });
    }
    const maxElements = int(args.max_elements);
    const query = str(args.query);
    const since = str(args.since);
    const r = await this.drive(caller, "get_window_state", {
      ...this.windowArgs(target),
      ...(query ? { query } : {}),
      ...(since ? { since } : { full_output: true }),
      ...(maxElements !== undefined ? { max_elements: maxElements } : {}),
      include_screenshot: args.screenshot !== false,
      ...this.screenshotArgs(args),
    });
    this.assertNotStopped(caller.threadId, epoch);
    if (r.isError) return err("driver_error", r.text);
    this.recordElementsFromResult(target, r.data, r.image);
    const screenText = treeMarkdownOrText(r.data, r.text);
    const isPartial = Boolean(query || since);
    this.observations.record(caller.threadId, target.appId, target.windowId, screenText, isPartial);
    this.consent.audit({
      type: "observe",
      threadId: caller.threadId,
      appId: target.appId,
      windowId: target.windowId,
    });
    return {
      status: "ok",
      result: {
        app: target.appId,
        window_id: target.windowId,
        snapshot_id: r.data.snapshot_id,
        screen_text: wrapScreenText(screenText),
        ...(r.image ? { screenshot: r.image } : {}),
      },
    };
  }

  private async act(
    args: Args,
    caller: CallerContext,
    epoch: { global: number; thread: number },
  ): Promise<ToolOutcome> {
    const steps = (
      Array.isArray(args.steps) ? args.steps : args.action ? [args.action] : []
    ) as Array<{ tool?: string; args?: Args }>;
    if (steps.length === 0) return err("invalid", "give an action or steps");
    if (steps.length > MAX_STEPS) return err("invalid", `at most ${MAX_STEPS} steps per call`);
    const bad = steps.find((s) => !s.tool || !STEP_TOOL_SET.has(s.tool));
    if (bad) return err("invalid", `unknown action ${String(bad.tool)}`);

    const target = await this.resolve(args, caller);
    this.assertNotStopped(caller.threadId, epoch);
    if ("status" in target) return target;
    const gated = this.gateTarget(target, caller, "act", true);
    if (gated) return gated;

    const hasTextStep = steps.some((s) => isTextInputStep(s));
    if (hasTextStep) {
      const obs = this.observations.fresh(caller.threadId, target.appId, target.windowId);
      if (obs === undefined) {
        return err(
          "stale_observation",
          "observe this window (computer_observe) right before typing into it",
        );
      }
      if (targetsSecureField(steps, obs)) {
        return {
          status: "handoff",
          message:
            "This is a password or secure field. Ask the user to type it themselves (computer_handoff).",
        };
      }
    }

    const lastStep = steps[steps.length - 1];
    const firstAim = this.resolveStepCursor(target, steps[0]);
    this.attachOverlayOnce(caller, target, firstAim.label);

    const delayMs = int(args.delay_ms) ?? 0;
    const hasMenuStep = steps.some((s) => s.tool === "invoke_menu");
    const isVisual =
      target.windowId !== undefined &&
      (target.isOnScreen === true || this.stream.isWatching(target.windowId));
    let foreground = false;
    let r: DriverResult;

    if (hasMenuStep || isVisual) {
      const results: unknown[] = [];
      let lastResult: DriverResult = { isError: false, data: {}, text: "" };
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        this.assertNotStopped(caller.threadId, epoch);
        const aim = this.resolveStepCursor(target, step);
        if (target.windowId !== undefined) {
          this.overlay.note({ windowId: target.windowId, note: aim.label });
        }
        const waitMs = this.emitResolvedCursor(target, aim);
        if (isVisual && waitMs > 0) {
          await this.sleepAbortable(waitMs, caller.threadId, epoch);
        }

        if (step.tool === "invoke_menu") {
          const path = (step.args?.path ?? []) as string[];
          lastResult = await this.drive(caller, "invoke_menu", {
            ...this.windowArgs(target),
            path,
            delivery_mode: "background",
          });
          if (isBackgroundUnavailable(lastResult)) {
            foreground = true;
            lastResult = await this.gate.run(
              async (check) => {
                await check();
                return this.drive(caller, "invoke_menu", {
                  ...this.windowArgs(target),
                  path,
                  delivery_mode: "foreground",
                });
              },
              caller.threadId,
              target.pid,
            );
          }
        } else {
          const singleBatch: Args = {
            ...this.windowArgs(target),
            steps: [{ tool: step.tool, args: sanitizeStepArgs(step.args) }],
          };
          lastResult = await this.runStepsWithCaptureRetry(caller, target, singleBatch);
          if (isBackgroundUnavailable(lastResult)) {
            foreground = true;
            lastResult = await this.gate.run(
              async (check) => {
                await check();
                return this.drive(caller, "run_steps", {
                  ...singleBatch,
                  foreground_fallback: true,
                });
              },
              caller.threadId,
              target.pid,
            );
          }
        }
        const failed = lastResult.isError || failedStepIndex(lastResult) !== undefined;
        results.push({ index: i, tool: step.tool, ok: !failed });
        if (target.windowId !== undefined) this.stream.bump(target.windowId);
        if (failed) {
          lastResult = { ...lastResult, isError: true };
          break;
        }
        if (delayMs > 0 && i < steps.length - 1) {
          await this.sleepAbortable(delayMs, caller.threadId, epoch);
        }
      }
      if (!lastResult.isError && args.look_after === true) {
        const obs = await this.drive(caller, "get_window_state", {
          ...this.windowArgs(target),
          full_output: true,
          include_screenshot: args.screenshot !== false,
          ...(str(args.query) ? { query: args.query } : {}),
          ...this.screenshotArgs(args),
        });
        this.recordElementsFromResult(target, obs.data, obs.image);
        const obsText = treeMarkdownOrText(obs.data, obs.text);
        r = {
          isError: obs.isError,
          data: { steps: results, observation: obs.data },
          text: obsText,
          ...(obs.image ? { image: obs.image } : {}),
        };
      } else {
        r = {
          isError: lastResult.isError,
          data: { steps: results },
          text: lastResult.text,
        };
      }
    } else {
      const lastAim = this.resolveStepCursor(target, lastStep);
      this.emitResolvedCursor(target, lastAim);
      const sanitizedSteps = steps.map((s) => ({ tool: s.tool, args: sanitizeStepArgs(s.args) }));
      const observeOpts =
        args.look_after === true
          ? {
              observe: {
                include_screenshot: args.screenshot !== false,
                since: null,
                full_output: true,
                ...(str(args.query) ? { query: args.query } : {}),
                ...this.screenshotArgs(args),
              },
            }
          : {};
      const batch: Args = {
        ...this.windowArgs(target),
        steps: sanitizedSteps,
        ...(delayMs > 0 ? { delay_ms: delayMs } : {}),
        ...observeOpts,
      };
      r = await this.runStepsWithCaptureRetry(caller, target, batch);
      if (isBackgroundUnavailable(r)) {
        // Retry ONLY from the failed step onward so completed earlier steps are never replayed.
        const failIdx = failedStepIndex(r) ?? 0;
        const remainingSteps = sanitizedSteps.slice(Math.max(0, failIdx));
        if (remainingSteps.length > 0) {
          foreground = true;
          r = await this.gate.run(
            async (check) => {
              await check();
              return this.drive(caller, "run_steps", {
                ...batch,
                steps: remainingSteps,
                foreground_fallback: true,
              });
            },
            caller.threadId,
            target.pid,
          );
        }
      }
      if (args.look_after === true && !r.isError) {
        this.recordElementsFromResult(target, r.data, r.image);
      }
    }

    this.assertNotStopped(caller.threadId, epoch);
    const failed = r.isError || failedStepIndex(r) !== undefined;
    if (target.windowId !== undefined) this.stream.bump(target.windowId);
    this.consent.audit({
      type: "act",
      threadId: caller.threadId,
      appId: target.appId,
      windowId: target.windowId,
      tools: steps.map((s) => s.tool),
      foreground,
      ok: !failed,
    });
    if (failed) return err("driver_error", r.text || "the action failed");
    const lookAfterText = args.look_after === true ? treeMarkdownOrText(r.data, r.text) : "";
    if (args.look_after === true) {
      this.observations.record(
        caller.threadId,
        target.appId,
        target.windowId,
        lookAfterText,
        Boolean(str(args.query)),
      );
    }
    const obsSnapshotId =
      (r.data.observation as { state?: { snapshot_id?: string }; snapshot_id?: string } | undefined)
        ?.state?.snapshot_id ??
      (r.data.observation as { snapshot_id?: string } | undefined)?.snapshot_id;
    return {
      status: "ok",
      result: {
        steps: sanitizeStepResults(r.data.steps),
        foreground,
        ...(obsSnapshotId ? { snapshot_id: obsSnapshotId } : {}),
        ...(args.look_after === true ? { screen_text: wrapScreenText(lookAfterText) } : {}),
        ...(r.image ? { screenshot: r.image } : {}),
      },
    };
  }

  private async runStepsWithCaptureRetry(
    caller: CallerContext,
    target: Target,
    batch: Args,
  ): Promise<DriverResult> {
    let res = await this.drive(caller, "run_steps", batch);
    if (isWindowNeverRead(res) && target.windowId !== undefined) {
      // JPEG observations do not mint a cua-driver capture_id; register one PNG frame and retry once.
      await this.drive(caller, "get_window_state", {
        ...this.windowArgs(target),
        include_accessibility_tree: false,
        include_screenshot: true,
        screenshot_format: "png",
      }).catch(() => undefined);
      res = await this.drive(caller, "run_steps", batch);
    }
    return res;
  }

  private async fingerprint(caller: CallerContext, target: Target): Promise<string | undefined> {
    const r = await this.drive(caller, "get_window_state", {
      ...this.windowArgs(target),
      include_accessibility_tree: false,
      display_only: true,
    });
    return r.image ? frameHash(r.image.data) : undefined;
  }

  private async draw(
    args: Args,
    caller: CallerContext,
    epoch: { global: number; thread: number },
  ): Promise<ToolOutcome> {
    const target = await this.resolve(args, caller);
    this.assertNotStopped(caller.threadId, epoch);
    if ("status" in target) return target;
    const gated = this.gateTarget(target, caller, "draw", true);
    if (gated) return gated;

    const toPoints = (v: unknown) =>
      Array.isArray(v)
        ? (v as Point[]).filter((p) => typeof p?.x === "number" && typeof p?.y === "number")
        : [];
    const control = toPoints(args.control_points);
    const path = control.length >= 2 ? sampleBezier(control) : resample(toPoints(args.points));
    if (path.length < 2) return err("invalid", "give at least two points or control_points");

    this.attachOverlayOnce(caller, target, "Drawing");
    const isVisual =
      target.windowId !== undefined &&
      (target.isOnScreen === true || this.stream.isWatching(target.windowId));
    const startScaled = this.scaleShotPoint(target, path[0]!.x, path[0]!.y);
    if (target.windowId !== undefined) {
      // Glide cleanly to the stroke start before pen down.
      const waitMs = this.emitResolvedCursor(target, {
        x: startScaled.x,
        y: startScaled.y,
        action: "move",
        label: "Drawing",
      });
      if (isVisual && waitMs > 0) {
        await this.sleepAbortable(waitMs, caller.threadId, epoch);
      }
    }
    const driver = await this.getDriver();
    const hasPenTools = driver.tools.has("mouse_button_down");
    this.penDown.set(caller.threadId, target);
    let succeeded = false;
    try {
      const outcome = await drawStroke(
        {
          penTools: hasPenTools,
          runSteps: (batch) => this.runStepsWithCaptureRetry(caller, target, batch),
          fingerprint: () => this.fingerprint(caller, target),
          foreground: (fn) =>
            this.gate.run(
              async (check) => {
                await check();
                return fn();
              },
              caller.threadId,
              target.pid,
            ),
          ...(isVisual && target.windowId !== undefined
            ? {
                onSegment: (seg) => {
                  const a = this.scaleShotPoint(target, seg.from.x, seg.from.y);
                  const b = this.scaleShotPoint(target, seg.to.x, seg.to.y);
                  this.emitResolvedCursor(target, {
                    x: a.x,
                    y: a.y,
                    toX: b.x,
                    toY: b.y,
                    action: "drag",
                    label: "Drawing",
                    live: true,
                    durationMs: Math.max(80, seg.durationMs + 40),
                  });
                },
              }
            : {}),
        },
        path,
        {
          ...(target.pid !== undefined ? { pid: target.pid } : {}),
          ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
        },
      );
      succeeded = outcome.status === "ok";
      const end = this.scaleShotPoint(target, path[path.length - 1]!.x, path[path.length - 1]!.y);
      this.emitResolvedCursor(target, {
        x: end.x,
        y: end.y,
        action: "drag",
        label: "Drawing",
        live: true,
      });
      this.consent.audit({
        type: "draw",
        threadId: caller.threadId,
        appId: target.appId,
        windowId: target.windowId,
        points: path.length,
        status: outcome.status,
      });
      return outcome;
    } finally {
      this.penDown.delete(caller.threadId);
      // Best-effort pen lift if a stroke threw or failed mid-draw so the mouse button never sticks down.
      if (!succeeded && driver.tools.has("mouse_button_up")) {
        await driver.call("mouse_button_up", this.windowArgs(target)).catch(() => undefined);
      }
    }
  }

  private async app(
    args: Args,
    caller: CallerContext,
    epoch: { global: number; thread: number },
  ): Promise<ToolOutcome> {
    const action = str(args.action);
    const appArg = str(args.app ?? args.appId);
    if (!appArg) return err("invalid", "give app");
    if (action === "launch") {
      if (isBlockedApp({ appId: appArg }))
        return { status: "blocked", message: `${appArg} can never be operated by an agent` };
      const consent = this.consent.check({
        threadId: caller.threadId,
        appId: appArg,
        ...(!appArg.includes(".") ? { appName: appArg } : {}),
        operation: "app:launch",
        reason: isProtectedApp({ appId: appArg }) ? "protected_app" : "control_app",
        ...(caller.autoApprove !== undefined ? { autoApprove: caller.autoApprove } : {}),
      });
      if (consent) return consent;
      const r = await this.drive(
        caller,
        "launch_app",
        appArg.includes(".") ? { bundle_id: appArg } : { name: appArg },
      );
      this.assertNotStopped(caller.threadId, epoch);
      let resultData = r.data;
      // If the app launched cold and its window is not ready yet, wait briefly so the first call returns it.
      const launchState = r.data.launch_state as { window_ready?: boolean } | undefined;
      const existingWins = Array.isArray(r.data.windows) ? r.data.windows : [];
      if (!r.isError && launchState?.window_ready === false && existingWins.length === 0) {
        const pid = int(r.data.pid);
        for (let attempt = 0; attempt < 6; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          this.assertNotStopped(caller.threadId, epoch);
          const winsRes = await this.drive(
            caller,
            "list_windows",
            pid !== undefined ? { pid } : { app: appArg },
          ).catch(() => undefined);
          const found = ((winsRes?.data.windows ?? []) as RawWindow[])
            .filter((w) => w.kind !== "window_sharing_indicator")
            .sort((a, b) => {
              const layerDiff = (a.layer ?? 0) - (b.layer ?? 0);
              if (layerDiff !== 0) return layerDiff;
              const aTitled = (a.title ?? a.name ?? "").trim().length > 0 ? 0 : 1;
              const bTitled = (b.title ?? b.name ?? "").trim().length > 0 ? 0 : 1;
              if (aTitled !== bTitled) return aTitled - bTitled;
              return (
                (b.bounds?.width ?? 0) * (b.bounds?.height ?? 0) -
                (a.bounds?.width ?? 0) * (a.bounds?.height ?? 0)
              );
            });
          if (found.length > 0) {
            resultData = { ...r.data, windows: found };
            break;
          }
        }
      }
      this.consent.audit({
        type: "app",
        action,
        threadId: caller.threadId,
        appId: appArg,
        ok: !r.isError,
      });
      return r.isError ? err("driver_error", r.text) : { status: "ok", result: resultData };
    }
    const target = await this.resolve(args, caller);
    this.assertNotStopped(caller.threadId, epoch);
    if ("status" in target) return target;
    if (action === "kill") {
      if (isBlockedApp(target))
        return { status: "blocked", message: `${target.name} can never be operated by an agent` };
      const consent = this.consent.check({
        threadId: caller.threadId,
        appId: target.appId,
        appName: target.name,
        operation: "app:kill",
        reason: "kill_app",
        ...(caller.autoApprove !== undefined ? { autoApprove: caller.autoApprove } : {}),
      });
      if (consent) return consent;
    } else {
      const gated = this.gateTarget(target, caller, `app:${action}`, true);
      if (gated) return gated;
    }
    const r =
      action === "kill"
        ? await this.drive(caller, "kill_app", { pid: target.pid })
        : action === "focus"
          ? await this.drive(caller, "bring_to_front", { pid: target.pid })
          : action === "quit"
            ? await this.drive(caller, "hotkey", {
                ...this.windowArgs(target),
                keys: this.platform === "darwin" ? ["cmd", "q"] : ["alt", "f4"],
              })
            : undefined;
    this.assertNotStopped(caller.threadId, epoch);
    if (!r) return err("invalid", "action is launch, focus, quit or kill");
    this.consent.audit({
      type: "app",
      action,
      threadId: caller.threadId,
      appId: target.appId,
      ok: !r.isError,
    });
    return r.isError ? err("driver_error", r.text) : { status: "ok", result: r.data };
  }

  private async clipboard(
    args: Args,
    caller: CallerContext,
    epoch: { global: number; thread: number },
  ): Promise<ToolOutcome> {
    const write = args.action === "write";
    const consent = this.consent.check({
      threadId: caller.threadId,
      appId: "clipboard",
      operation: write ? "clipboard:write" : "clipboard:read",
      reason: "clipboard",
      ...(caller.autoApprove !== undefined ? { autoApprove: caller.autoApprove } : {}),
    });
    if (consent) return consent;
    const r = write
      ? await this.drive(caller, "clipboard_write", { text: str(args.text) ?? "" })
      : await this.drive(caller, "clipboard_read", { include_text: true });
    this.assertNotStopped(caller.threadId, epoch);
    this.consent.audit({
      type: "clipboard",
      action: write ? "write" : "read",
      threadId: caller.threadId,
      ok: !r.isError,
    });
    if (r.isError) return err("driver_error", r.text);
    return {
      status: "ok",
      result: write ? { written: true } : { screen_text: wrapScreenText(r.text) },
    };
  }

  private handoff(args: Args, caller: CallerContext): ToolOutcome {
    const message =
      str(args.message) ?? "Please take over on the computer, then tell the agent to continue.";
    const windowId = int(args.window_id ?? args.windowId);
    if (windowId !== undefined && this.attachedWindows.has(windowId)) {
      this.overlay.handoff?.({ windowId, open: true, message });
    } else {
      for (const [wid, ownerThread] of this.attachedWindows) {
        if (ownerThread === caller.threadId) {
          this.overlay.handoff?.({ windowId: wid, open: true, message });
        }
      }
    }
    this.consent.audit({
      type: "handoff",
      threadId: caller.threadId,
      appId: str(args.app),
      message,
    });
    return { status: "handoff", message };
  }

  private async session(args: Args, caller: CallerContext): Promise<ToolOutcome> {
    if (args.action === "release") {
      this.detachThreadOverlays(caller.threadId);
      return { status: "ok", result: { released: this.leases.release(caller.threadId) } };
    }
    if (args.action === "stop") return { status: "ok", result: await this.stop(caller.threadId) };
    return {
      status: "ok",
      result: {
        computer: this.consent.device,
        leases: this.leases.heldBy(caller.threadId),
        pending: this.consent.list().filter((p) => p.threadId === caller.threadId),
        cursor: cursorLabel(caller),
      },
    };
  }

  /** Cancel in-flight calls, lift any held pen, end foreground bursts, drop leases and overlays. */
  async stop(threadId?: string): Promise<{ cancelled: number; released: number }> {
    if (threadId === undefined) {
      this.globalStopGen++;
    } else {
      this.stopGen.set(threadId, (this.stopGen.get(threadId) ?? 0) + 1);
    }
    let cancelled = 0;
    for (const [id, set] of this.controllers) {
      if (threadId !== undefined && id !== threadId) continue;
      for (const controller of set) {
        controller.abort();
        cancelled++;
      }
      set.clear();
      this.controllers.delete(id);
    }
    if (threadId === undefined) this.gate.abortAll();
    else this.gate.abortThread(threadId);
    const driver = await this.getDriver().catch(() => undefined);
    for (const [id, target] of this.penDown) {
      if (threadId !== undefined && id !== threadId) continue;
      this.penDown.delete(id);
      if (driver?.tools.has("mouse_button_up")) {
        await driver.call("mouse_button_up", this.windowArgs(target)).catch(() => undefined);
      }
    }
    const released = this.leases.release(threadId);
    this.detachThreadOverlays(threadId);
    if (threadId !== undefined) {
      this.observations.forget(threadId);
      this.consent.dropThread(threadId);
    } else {
      this.observations.forget();
      this.consent.dropAll();
      this.cursors.clear();
      this.elementCoords.clear();
    }
    this.consent.audit({ type: "stop", threadId: threadId ?? "*", cancelled, released });
    return { cancelled, released };
  }

  private async captureWindow(windowId: number): Promise<CapturedFrame | undefined> {
    const streamCaller: CallerContext = { threadId: "stream", label: "vixi-stream" };
    let known = this.windows.get(windowId);
    if (!known || known.pid === undefined) {
      await this.listing(streamCaller).catch(() => undefined);
      known = this.windows.get(windowId);
    }
    if (!known || known.pid === undefined || isBlockedApp(known) || isProtectedApp(known)) {
      return undefined;
    }
    const r = await this.drive(streamCaller, "get_window_state", {
      window_id: windowId,
      pid: known.pid,
      include_accessibility_tree: false,
      display_only: true,
      screenshot_format: "jpeg",
      screenshot_quality: 75,
      max_dimension: 1280,
    });
    if (r.isError || !r.image) return undefined;
    const size = imageSize(r.image.data);
    return {
      mime: r.image.mime.includes("jpeg") ? "image/jpeg" : "image/png",
      data: r.image.data,
      width: int(r.data.width) ?? int(r.data.screenshot_width) ?? size.width,
      height: int(r.data.height) ?? int(r.data.screenshot_height) ?? size.height,
    };
  }
}

function withActions(report: HealthReport): HealthReport {
  return { ...report, actions: setupActions(report.platform, report.missing) };
}
