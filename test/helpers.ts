// The engine with everything native replaced: a driver that knows four apps, an overlay that answers at once, and a pen.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, vi } from "vitest";

import { ConsentStore } from "../src/consent.ts";
import type { Driver, DriverCallOptions, DriverResult, Drivers } from "../src/driver/mcpStdio.ts";
import { ComputerEngine, type EngineOptions } from "../src/engine.ts";
import type { CursorMessage, Overlay, OverlayEvent } from "../src/overlay.ts";
import type { Pen, PenJob } from "../src/pen.ts";
import type { CallerContext, ComputerToolName, Read, ToolOutcome } from "../src/protocol.ts";

type Args = Record<string, unknown>;
type Handler = (args: Args, options?: DriverCallOptions) => DriverResult | Promise<DriverResult>;

export const answer = (
  data: Args = {},
  text = "",
  more: Partial<DriverResult> = {},
): DriverResult => ({ isError: false, data, text, ...more });

const dirs: string[] = [];
export function tempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vixi-computer-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** A PNG of nothing but a header, which is all anyone reads of it. `seed` makes it another picture. */
export function png(width: number, height: number, seed = 0): string {
  const bytes = Buffer.alloc(28);
  bytes.write("\x89PNG\r\n\x1a\n", 0, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes.writeUInt32BE(seed, 24);
  return bytes.toString("base64");
}

const APPS = [
  { name: "Notes", bundle_id: "com.apple.Notes", pid: 100, running: true },
  { name: "Calculator", bundle_id: "com.apple.calculator", pid: 200, running: true },
  { name: "1Password", bundle_id: "com.1password.1password", pid: 300, running: true },
  { name: "Terminal", bundle_id: "com.apple.Terminal", pid: 400, running: true },
  { name: "Safari", bundle_id: "com.apple.Safari", pid: 500, running: true, active: true },
];

const BOUNDS = { x: 100, y: 50, width: 600, height: 400 };

const WINDOWS = [
  { window_id: 12, pid: 100, title: "", bounds: { x: 0, y: 0, width: 90, height: 40 } },
  { window_id: 11, pid: 100, title: "Groceries", bounds: BOUNDS, z_index: 2 },
  { window_id: 21, pid: 200, title: "Calculator", bounds: BOUNDS, z_index: 1 },
  { window_id: 22, pid: 200, title: "sharing", kind: "window_sharing_indicator" },
  { window_id: 31, pid: 300, title: "Vault", bounds: BOUNDS },
  { window_id: 41, pid: 400, title: "zsh", bounds: BOUNDS },
  { window_id: 51, pid: 500, title: "Start page", bounds: BOUNDS, z_index: 9 },
  { window_id: 52, pid: 500, title: "Downloads", bounds: BOUNDS, z_index: 5 },
];

/** What every window has in it. The first read gives them the refs e1, e2 and e3. */
export const ELEMENTS = [
  { element_index: 1, role: "AXButton", label: "Save", frame: { x: 110, y: 60, w: 40, h: 20 } },
  {
    element_index: 2,
    role: "AXTextField",
    label: "Search",
    frame: { x: 300, y: 60, w: 200, h: 20 },
  },
  {
    element_index: 3,
    role: "AXTextField",
    subrole: "AXSecureTextField",
    label: "Code",
    frame: null,
  },
];

export interface World {
  readonly engine: ComputerEngine;
  readonly drivers: Drivers;
  readonly consent: ConsentStore;
  /** Everything that happened, in order: driver calls by tool name, "cursor <label>", "set <state>", "pen". */
  readonly log: string[];
  readonly calls: Array<{ name: string; args: Args }>;
  readonly cursors: Array<{ windowId: number } & CursorMessage>;
  readonly jobs: PenJob[];
  /** What Vixi clicked and typed itself, keys as "shift+a". */
  readonly byHand: string[];
  press(event: OverlayEvent): void;
  /** Calls a tool as agent "t1", or as another. */
  call(name: ComputerToolName, args?: Args, caller?: Partial<CallerContext>): Promise<ToolOutcome>;
  of(tool: string): Args[];
}

export interface WorldOptions {
  readonly tools?: Record<string, Handler>;
  /** Whether anyone could see the windows, and how long the cursor takes. */
  readonly visible?: boolean;
  readonly glideMs?: number;
  readonly draw?: Pen["draw"];
  readonly press?: Pen["press"];
  readonly click?: Pen["click"];
  readonly engine?: Partial<EngineOptions>;
}

export function world(options: WorldOptions = {}): World {
  const log: string[] = [];
  const calls: World["calls"] = [];
  const cursors: World["cursors"] = [];
  const jobs: PenJob[] = [];
  const byHand: string[] = [];
  let snapshot = 0;
  let picture = 0;
  let acted = 0;

  const tools: Record<string, Handler> = {
    health_report: () => answer({ driver_version: "0.83.0", checks: [] }),
    list_apps: () => answer({ apps: APPS }),
    list_windows: ({ pid }) =>
      answer({
        windows: WINDOWS.filter((w) => pid === undefined || w.pid === pid).map((w) => ({
          app_name: APPS.find((app) => app.pid === w.pid)?.name,
          layer: 0,
          ...w,
        })),
      }),
    // Every step leaves its mark. A screenshot is twice the size of the window, as on a Retina display.
    get_window_state: ({ include_screenshot, session }) => {
      if (session !== "vixi") snapshot++;
      const marks = [{ role: "AXStaticText", value: `${acted} changes` }];
      const state = { snapshot_id: `s${snapshot}`, elements: ELEMENTS, observations: marks };
      return include_screenshot === false
        ? answer(state)
        : answer({ ...state, window_bounds: BOUNDS }, "", {
            image: { mime: "image/png", data: png(1200, 800, picture++) },
          });
    },
    run_steps: () => (acted++, answer({ steps: [] })),
    invoke_menu: () => (acted++, answer()),
    ...options.tools,
  };
  const driver: Driver = {
    async call(name, args, callOptions) {
      if (callOptions?.beforeSend) await callOptions.beforeSend();
      calls.push({ name, args });
      log.push(name);
      return (await tools[name]?.(args, callOptions)) ?? answer();
    },
    close: async () => undefined,
  };
  const drivers: Drivers = {
    get: async () => driver,
    close: async () => undefined,
    during: (work) => work(),
    generation: 0,
    restart: async () => void log.push("restart"),
  };

  let emit: (event: OverlayEvent) => void = () => undefined;
  const show = (windowId: number, message: CursorMessage) => {
    cursors.push({ windowId, ...message });
    log.push(`cursor ${message.label}`);
  };
  const overlay: Overlay = {
    set: (windowId, state) => log.push(`set ${windowId} ${state}`),
    cursor: async (windowId, message) => {
      show(windowId, message);
      return { ms: options.glideMs ?? 0, visible: options.visible ?? true };
    },
    follow: show,
    handoff: (_, message) => {
      log.push(message === undefined ? "banner off" : `banner ${message}`);
      return true;
    },
    interactive: (on) => log.push(`interactive ${on}`),
    remove: (windowId) => log.push(`remove ${windowId}`),
    float: async () => false,
    onEvent: (listener) => {
      emit = listener;
    },
    close: () => undefined,
  };
  const pen: Pen = {
    draw: async (job, signal, moved) => {
      jobs.push(job);
      log.push("pen");
      await options.draw?.(job, signal, moved);
    },
    click: async (windowId, click, signal) => {
      await options.click?.(windowId, click, signal);
      const { at, count, isRight, modifiers } = click;
      const what = [...modifiers, isRight ? "right" : "left"].join("+");
      byHand.push(`${windowId} ${what} ${count} at ${at.x},${at.y}`);
    },
    press: async (windowId, presses, signal) => {
      await options.press?.(windowId, presses, signal);
      const { keys, mouse } = presses;
      const pressed = keys.map(({ key, modifiers }) => [...modifiers, key].join("+"));
      const at = mouse ? ` at ${mouse.x},${mouse.y}` : "";
      byHand.push(`${windowId} ${pressed.join(" ")}${at}`);
    },
  };
  const consent = new ConsentStore({ device: "test-mac", home: tempDir() });
  const engine = new ComputerEngine({
    drivers,
    consent,
    overlay,
    ...(options.engine?.platform === "linux"
      ? { canForeground: false }
      : { pen, focus: async () => ({ password: false }) }),
    platform: "darwin",
    ...options.engine,
    // The user was here a moment ago, unless a test says otherwise.
    foreground: { idleMs: async () => 500, ...options.engine?.foreground },
  });
  return {
    engine,
    drivers,
    consent,
    log,
    calls,
    cursors,
    jobs,
    byHand,
    press: (event) => emit(event),
    call: (name, args = {}, caller = {}) =>
      engine.call(name, args, { threadId: "t1", autoApprove: true, ...caller }),
    of: (tool) => calls.filter((c) => c.name === tool).map((c) => c.args),
  };
}

export const result = (outcome: ToolOutcome): Record<string, unknown> => {
  if (outcome.status !== "ok") throw new Error(JSON.stringify(outcome));
  return outcome.result as Record<string, unknown>;
};

/** The text of windows in an answer, whether the call went well or not. */
export const screen = (outcome: ToolOutcome): string => {
  const read = "seen" in outcome ? outcome.seen : outcome.status === "ok" ? outcome.result : {};
  return (read as Read).screen_text ?? "";
};

/** Lets every promise that can settle now do so, with fake timers. */
export const settle = () => vi.advanceTimersByTimeAsync(0);
