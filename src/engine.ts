// The 8 computer_* tools: what a call may do (policy, consent, leases, who holds the window), what the user sees of it (the
// overlay's cursor arrives before each step acts), and the step itself, through cua-driver or the pen.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import { healthFromDriver, setupActions, setupOutcome, type ConsentStore } from "./consent.ts";
import { WindowControl } from "./control.ts";
import { DriverTransportError, type DriverResult, type Drivers } from "./driver/mcpStdio.ts";
import { busyWindow, failureOf, needsForeground, tidy, type Failure } from "./driver/results.ts";
import { describeStep, safeName } from "./labels.ts";
import {
  ForegroundGate,
  LeaseTable,
  TAKEN_OVER,
  UserActiveError,
  leaseKey,
  type ForegroundHooks,
  type Front,
} from "./leases.ts";
import { noOverlay, type CursorMessage, type Overlay, type OverlayEvent } from "./overlay.ts";
import { isPasswordField, spansFields, usesKeyboard, type RawElement } from "./passwords.ts";
import { drawPath, type Focus, type Pen } from "./pen.ts";
import { Pointer } from "./pointer.ts";
import { isBlockedApp, isProtectedApp, wrapScreenText } from "./policy.ts";
import type {
  CallerContext,
  ComputerToolName,
  ConsentReason,
  ErrorCode,
  HealthReport,
  StreamFrame,
  ToolOutcome,
} from "./protocol.ts";
import { redactSecrets } from "./redact.ts";
import { StreamHub, frameHash, type CapturedFrame } from "./stream.ts";
import { validateToolArgs, type DrawArgs, type Step } from "./tools.ts";
import { WindowDirectory, blocked, mainFirst, type WindowTarget } from "./windows.ts";
import { WindowMemory, contains, imageSize } from "./windowMemory.ts";
import { ENGLISH, type Words } from "./words.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

type Args = Readonly<Record<string, unknown>>;

/** The driver session of Vixi's own calls: listings, the live view, bringing a window forward. */
const SYSTEM = "vixi";
const HEALTH_OK_TTL_MS = 60_000;
const DRAG_MS = 400;
const DRAW_MS = 400;
const HANDOFF_MS = 300_000;
const LAUNCH_WAIT_MS = 5000;
const FOLLOW_MS = 60;
/** Nobody at the keyboard for this long: a window the user has to act on may come to the front by itself. */
const AWAY_MS = 3000;

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Open and Save panels are on macOS's layer for modal panels. */
const MODAL_LAYER = 8;

/** A window to answer, not a menu, a tooltip or a hint that comes and goes. */
const isDialog = ({ layer, title, bounds }: WindowTarget) =>
  (!layer || layer === MODAL_LAYER) &&
  Boolean(title || !bounds || (bounds.width >= 160 && bounds.height >= 80));

/** By convention: a menu item that ends in an ellipsis, and the keys for Open, Print and Save. */
const opensDialog = ({ tool, args }: Step) =>
  tool === "invoke_menu"
    ? Array.isArray(args?.path) && /(\.\.\.|…)$/.test(String(args.path.at(-1)))
    : tool === "hotkey" &&
      Array.isArray(args?.keys) &&
      args.keys.some((key) => /^(cmd|command|ctrl|control)$/i.test(String(key))) &&
      args.keys.some((key) => /^[ops]$/i.test(String(key)));

const fail = (code: ErrorCode, message: string): Extract<ToolOutcome, { status: "error" }> => ({
  status: "error",
  code,
  message: redactSecrets(message),
});

type HandoffEnd = "continued" | "window_closed";

/** One tool call. Stop, Take over or the client going away aborts it, wherever it is. */
interface Run {
  readonly caller: CallerContext;
  readonly signal: AbortSignal;
  readonly abort: (reason?: unknown) => void;
  windowId?: number;
  /** The call already has the foreground gate. */
  gated?: boolean;
}

interface StepsOutcome {
  readonly foreground: boolean;
  /** The step that went wrong. */
  readonly failure?: Failure & { readonly index: number };
}

export interface EngineOptions {
  readonly drivers: Drivers;
  readonly consent: ConsentStore;
  readonly overlay?: Overlay;
  readonly pen?: Pen;
  readonly focus?: (window: { pid: number; windowId: number }) => Promise<Focus>;
  readonly platform?: HealthReport["platform"];
  /** What the cursor says, in the user's language. */
  readonly words?: Words;
  readonly now?: () => number;
  readonly foreground?: Partial<ForegroundHooks>;
  readonly streamScheduler?: ConstructorParameters<typeof StreamHub>[0]["scheduler"];
}

export class ComputerEngine {
  readonly stream: StreamHub;
  readonly leases: LeaseTable;
  private readonly consent: ConsentStore;
  private readonly overlay: Overlay;
  private readonly control: WindowControl;
  private readonly pointer: Pointer;
  private readonly pen: Pen | undefined;
  private readonly focus: NonNullable<EngineOptions["focus"]>;
  private readonly drivers: Drivers;
  private readonly platform: HealthReport["platform"];
  private readonly words: Words;
  private readonly gate: ForegroundGate;
  private readonly hooks: ForegroundHooks;
  private readonly windows: WindowDirectory;
  private readonly memories = new Map<string, WindowMemory>();
  private readonly runs = new Set<Run>();
  private readonly handoffs = new Map<number, (end: HandoffEnd) => void>();
  private readonly now: () => number;
  private healthyUntil = 0;

  constructor(options: EngineOptions) {
    this.drivers = options.drivers;
    this.consent = options.consent;
    this.pen = options.pen;
    this.focus = options.focus ?? (async () => ({}));
    this.platform = options.platform ?? (process.platform as HealthReport["platform"]);
    this.words = options.words ?? ENGLISH;
    this.now = options.now ?? Date.now;
    this.leases = new LeaseTable({ now: this.now });
    this.windows = new WindowDirectory((tool) => this.system(tool, {}));

    this.overlay = options.overlay ?? noOverlay;
    this.control = new WindowControl(this.overlay);
    this.pointer = new Pointer(
      this.overlay,
      (windowId) => this.stream.isWatching(windowId),
      this.words,
    );
    this.overlay.onEvent((event) => this.onOverlay(event));

    this.hooks = { ...this.foregroundHooks(), ...options.foreground };
    this.gate = new ForegroundGate(this.hooks);
    this.stream = new StreamHub({
      capture: (windowId) => this.captureWindow(windowId),
      cursorFor: (windowId) => this.streamCursor(windowId),
      ...(options.streamScheduler ? { scheduler: options.streamScheduler } : {}),
      now: this.now,
    });
  }

  async health(signal?: AbortSignal): Promise<HealthReport> {
    let report: HealthReport = { platform: this.platform, ok: false, missing: ["driver"] };
    try {
      const driver = await this.drivers.get(SYSTEM);
      const result = await driver.call("health_report", {}, signal ? { signal } : undefined);
      if (!result.isError) report = healthFromDriver(result.data, this.platform);
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    this.healthyUntil = report.ok ? this.now() + HEALTH_OK_TTL_MS : 0;
    return { ...report, actions: setupActions(report.platform, report.missing) };
  }

  async call(name: ComputerToolName, args: Args, caller: CallerContext): Promise<ToolOutcome> {
    const problem = validateToolArgs(name, args);
    if (problem) return fail("invalid", problem);
    const controller = new AbortController();
    const abort = (reason?: unknown) => controller.abort(reason);
    const run: Run = { caller, signal: controller.signal, abort };
    this.runs.add(run);
    try {
      return await this.dispatch(run, name, args);
    } catch (error) {
      if (run.signal.aborted) {
        const held = run.windowId === undefined ? undefined : this.control.refusal(run.windowId);
        return held ?? fail("stopped", "stopped by the user");
      }
      if (error instanceof UserActiveError) return fail("user_active", error.message);
      return fail("driver_error", error instanceof Error ? error.message : String(error));
    } finally {
      this.runs.delete(run);
    }
  }

  private async dispatch(run: Run, name: ComputerToolName, args: Args): Promise<ToolOutcome> {
    if (name === "computer_session") return this.session(run, args);
    if (this.now() >= this.healthyUntil) {
      const setup = setupOutcome(this.consent.device, await this.health(run.signal));
      if (setup) return setup;
    }
    switch (name) {
      case "computer_list":
        return this.list(args);
      case "computer_observe":
        return args.full_screen === true ? this.observeScreen(run, args) : this.observe(run, args);
      case "computer_act":
        return this.act(run, args);
      case "computer_draw":
        return this.draw(run, args as Args & DrawArgs);
      case "computer_app":
        return this.app(run, args);
      case "computer_clipboard":
        return this.clipboard(run, args);
      case "computer_handoff":
        return this.handoff(run, args);
    }
  }

  /** Cancels a thread's calls, or everyone's, and lets go of its windows, leases and grants. */
  async stop(threadId?: string): Promise<{ cancelled: number; released: number }> {
    const mine = [...this.runs].filter((run) => !threadId || run.caller.threadId === threadId);
    for (const run of mine) run.abort();
    const released = this.leases.release(threadId);
    this.control.releaseThread(threadId);
    if (threadId === undefined) {
      this.memories.clear();
      this.consent.dropAll();
    } else {
      this.memories.delete(threadId);
      this.consent.dropThread(threadId);
      await this.drivers.close(threadId);
    }
    this.consent.audit({
      type: "stop",
      threadId: threadId ?? "*",
      cancelled: mine.length,
      released,
    });
    return { cancelled: mine.length, released };
  }

  // Tools

  private async list(args: Args): Promise<ToolOutcome> {
    const filter = str(args.app)?.toLowerCase();
    const apps = (await this.windows.list()).filter(
      (a) => !filter || a.appId.toLowerCase() === filter || a.name.toLowerCase().includes(filter),
    );
    return { status: "ok", result: { computer: this.consent.device, apps } };
  }

  private async observe(run: Run, args: Args): Promise<ToolOutcome> {
    const target = await this.windows.resolve(args);
    if ("status" in target) return target;
    const refused = this.refuse(run, target, "observe", false);
    if (refused) return refused;
    return this.using(run, target, async () => {
      const read = await this.read(run, target, args);
      if (read.status !== "ok") return read;
      this.audit(run, target, { type: "observe" });
      return {
        status: "ok",
        result: { app: target.appId, window_id: target.windowId, ...read.result },
      };
    });
  }

  private async observeScreen(run: Run, args: Args): Promise<ToolOutcome> {
    const asked = this.ask(
      run,
      { appId: "desktop", name: "desktop" },
      "full_screen",
      "full_screen",
    );
    if (asked) return asked;
    const result = await this.drive(run, "get_desktop_state", screenshotArgs(args));
    if (result.isError) return fail("driver_error", result.text);
    this.consent.audit({ type: "observe", threadId: run.caller.threadId, appId: "desktop" });
    return {
      status: "ok",
      result: {
        screen_text: wrapScreenText(result.text),
        ...(result.image ? { screenshot: result.image } : {}),
      },
    };
  }

  private async act(run: Run, args: Args): Promise<ToolOutcome> {
    const steps = args.steps as ReadonlyArray<Step>;
    // An agent that names an element of a dialog means that dialog, not the app's main window.
    const window_id = args.window_id ?? this.memory(run).windowOf(steps);
    const target = await this.windows.resolve({ ...args, window_id });
    if ("status" in target) return target;
    const refused = this.refuse(run, target, "act", true);
    if (refused) return refused;
    return this.using(run, target, async () => {
      const unfit = this.refuseSteps(run, target, steps);
      if (unfit) return unfit;
      const before = this.windows.ofApp(target.pid);
      const { foreground, failure } = await this.besideUser(run, target, () =>
        this.runSteps(run, target, steps, num(args.delay_ms)),
      );
      this.audit(run, target, {
        type: "act",
        tools: steps.map((step) => step.tool),
        foreground,
        ok: !failure,
      });
      const last = steps.at(-1)!;
      const patience = failure ? 0 : opensDialog(last) ? 600 : args.look_after === true ? 200 : 0;
      const opened = await this.openedSince(run, before, target, patience);
      if (failure) {
        const { index } = failure;
        if (failure.code === PASSWORD_FIELD) {
          const which = `step ${index} (${steps[index]?.tool}) did not run, ${index} before it did`;
          return { status: "handoff", message: `${which}. ${failure.message}` };
        }
        return fail(
          "driver_error",
          `step ${index} (${steps[index]?.tool}) failed, ${index} before it ran: ${this.reason(failure, target)}. Read the window again before the next step.`,
        );
      }
      const done = { steps: steps.length, foreground };
      const dialog = opened[0];
      const windows = opened.map((w) => ({ window_id: w.windowId, title: w.title }));
      const result = dialog ? { ...done, opened: windows } : done;
      if (args.look_after !== true) return { status: "ok", result };
      const { window, after } = await this.lookAfter(run, target, dialog ?? target, args);
      if (after.status !== "ok") return after;
      return {
        status: "ok",
        result: { ...result, window_id: window.windowId, ...after.result },
      };
    });
  }

  /** Reads the window that shows what the steps did. Pressing OK closes a dialog: then it is the app's main window. */
  private async lookAfter(
    run: Run,
    target: WindowTarget,
    window: WindowTarget,
    args: Args,
  ): Promise<{ window: WindowTarget; after: ToolOutcome<Args> }> {
    const after =
      window === target
        ? await this.read(run, window, args)
        : await this.using(run, window, () => this.read(run, window, args));
    if (after.status !== "error" || window.windowId === undefined) return { window, after };
    const main = await this.windows.resolve({ app: window.appId });
    if ("status" in main || this.windows.known(window.windowId)) return { window, after };
    return { window: main, after: await this.using(run, main, () => this.read(run, main, args)) };
  }

  /**
   * Windows the steps opened: a dialog takes the app's keyboard, and the agent has to know its id to answer it. Apps show
   * one a moment after the click that asked for it.
   */
  private async openedSince(
    run: Run,
    before: ReadonlyArray<WindowTarget>,
    { pid }: WindowTarget,
    patience: number,
  ): Promise<WindowTarget[]> {
    if (pid === undefined) return [];
    for (const until = this.now() + patience; ;) {
      await this.windows.list();
      const opened = this.windows
        .ofApp(pid)
        .filter((w) => isDialog(w) && !before.some((old) => old.windowId === w.windowId));
      if (opened.length > 0 || this.now() >= until) return opened;
      await pause(50, run.signal);
    }
  }

  private reason(failure: Failure, target: WindowTarget): string {
    const busy = busyWindow(failure.message);
    if (busy === undefined || busy === target.windowId) return tidy(failure.message);
    const title = safeName(this.windows.known(busy)?.title ?? "");
    return `window ${busy}${title && ` "${title}"`} of the app has its keyboard: finish or close that one first`;
  }

  private async draw(run: Run, args: Args & DrawArgs): Promise<ToolOutcome> {
    const { pen } = this;
    if (!pen) {
      return fail("invalid", "computer_draw needs macOS: use drag steps in computer_act instead");
    }
    const target = await this.windows.resolve(args);
    if ("status" in target) return target;
    const refused = this.refuse(run, target, "draw", true);
    if (refused) return refused;
    const { windowId, bounds } = target;
    const shot = windowId === undefined ? undefined : this.memory(run).shot(windowId);
    if (windowId === undefined || !bounds || !shot) return NO_SCREENSHOT;

    const strokes = args.strokes ?? [args.points ?? []];
    const outside = strokes.flat().find((p) => p.x > shot.width || p.y > shot.height);
    if (outside) {
      return fail(
        "invalid",
        `(${outside.x}, ${outside.y}) is outside the ${shot.width}×${shot.height} screenshot`,
      );
    }
    const ms = args.duration_ms ?? DRAW_MS;
    const paths = strokes.map((stroke) =>
      drawPath(stroke, { smooth: args.smooth, ms }).map((p) => ({
        x: Math.min(Math.max((p.x * bounds.width) / shot.width, 0), bounds.width - 1),
        y: Math.min(Math.max((p.y * bounds.height) / shot.height, 0), bounds.height - 1),
      })),
    );
    return this.using(run, target, async () => {
      const before = await this.fingerprint(run, target);
      const drawing = { action: "drag", label: this.words.drawing } as const;
      await this.show(run, target, { ...drawing, at: paths[0]![0]! });
      await this.besideUser(run, target, () =>
        pen.draw({ windowId, strokes: paths, ms }, run.signal, (at) =>
          this.pointer.follow(windowId, { ...drawing, at, live: true }),
        ),
      );
      this.stream.bump(windowId);
      // The window looks active while the pen is on it, which must not pass for ink; and some apps paint late.
      let changed = before === undefined;
      for (const settle of [100, 300]) {
        if (changed) break;
        await pause(settle, run.signal);
        changed = before !== (await this.fingerprint(run, target));
      }
      this.audit(run, target, { type: "draw", strokes: paths.length, changed });
      return changed
        ? { status: "ok", result: { strokes: paths.length } }
        : fail(
            "no_visible_change",
            "the window looks the same as before: check the selected tool and where the canvas is. Some apps do not repaint a canvas that other windows cover: computer_app focus shows it",
          );
    });
  }

  private async app(run: Run, args: Args): Promise<ToolOutcome> {
    if (args.action === "launch") return this.launch(run, args.app as string);
    const target = await this.windows.resolve(args);
    if ("status" in target) return target;
    const action = args.action as "focus" | "quit" | "kill";
    const held = this.windows.ofApp(target.pid).map((w) => this.control.refusal(w.windowId!));
    const refused =
      held.find(Boolean) ??
      (action === "kill"
        ? this.ask(run, target, "app:kill", "kill_app")
        : this.refuse(run, target, `app:${action}`, true));
    if (refused) return refused;
    const quitKeys = this.platform === "darwin" ? ["cmd", "q"] : ["alt", "f4"];
    const result = await {
      focus: () => this.drive(run, "bring_to_front", windowArgs(target)),
      quit: () => this.drive(run, "hotkey", { ...windowArgs(target), keys: quitKeys }),
      kill: () => this.drive(run, "kill_app", { pid: target.pid }),
    }[action]();
    this.audit(run, target, { type: "app", action, ok: !result.isError });
    return result.isError
      ? fail("driver_error", result.text)
      : { status: "ok", result: { app: target.appId, action } };
  }

  private async launch(run: Run, wanted: string): Promise<ToolOutcome> {
    // Its name may be a translation or a path, so what it may do is decided by what the system knows it as.
    const app = await this.windows.installed(wanted);
    if ("status" in app) return app;
    if (isBlockedApp(app)) return blocked(app.name);
    const reason = isProtectedApp(app) ? "protected_app" : "control_app";
    const asked = this.ask(run, app, "app:launch", reason);
    if (asked) return asked;
    const byId = /^[\w-]+(\.[\w-]+)+$/.test(app.appId);
    const result = await this.drive(
      run,
      "launch_app",
      byId ? { bundle_id: app.appId } : { name: app.name },
    );
    this.audit(run, app, { type: "app", action: "launch", ok: !result.isError });
    if (result.isError) return fail("driver_error", result.text);

    // A cold start may answer before the first window is there: the agent's next call needs its id.
    const pid = num(result.data.pid);
    let windows = mainFirst(result.data.windows);
    const until = this.now() + LAUNCH_WAIT_MS;
    while (pid !== undefined && !windows.length && this.now() < until) {
      await pause(200, run.signal);
      windows = mainFirst((await this.drive(run, "list_windows", { pid })).data.windows);
    }
    const { appId, name } = app;
    const windowId = windows[0]?.window_id;
    if (windowId !== undefined) {
      const opened = { appId, name, windowId };
      await this.using(run, opened, async () => {
        await this.show(run, opened, {
          action: "move",
          label: this.words.open.replace("{0}", () => safeName(name)),
        });
        return { status: "ok", result: {} };
      });
    }
    return {
      status: "ok",
      result: {
        app: appId,
        name,
        windows: windows.map((w) => ({
          window_id: w.window_id,
          title: redactSecrets(w.title ?? ""),
        })),
      },
    };
  }

  private async clipboard(run: Run, args: Args): Promise<ToolOutcome> {
    const action = args.action as "read" | "write";
    const clipboard = { appId: "clipboard", name: "clipboard" };
    const asked = this.ask(run, clipboard, `clipboard:${action}`, "clipboard");
    if (asked) return asked;
    const result =
      action === "write"
        ? await this.drive(run, "clipboard_write", { text: args.text })
        : await this.drive(run, "clipboard_read", { include_text: true });
    this.audit(run, clipboard, { type: "clipboard", action, ok: !result.isError });
    if (result.isError) return fail("driver_error", result.text);
    return {
      status: "ok",
      result: action === "write" ? { written: true } : { screen_text: wrapScreenText(result.text) },
    };
  }

  /** Waits for the user to do their part and press Continue on the window. */
  private async handoff(run: Run, args: Args): Promise<ToolOutcome> {
    const message = args.message as string;
    const last = this.control.windowsOf(run.caller.threadId).at(-1);
    const named = args.app !== undefined || args.window_id !== undefined;
    if (!named && last === undefined) return { status: "handoff", message };
    const target = await this.windows.resolve(named ? args : { window_id: last });
    if ("status" in target) return target;
    const { windowId } = target;
    if (windowId === undefined) return { status: "handoff", message };
    const refused = this.refuse(run, target, "handoff", true);
    if (refused) return refused;
    if (this.handoffs.has(windowId)) {
      return fail("invalid", "a handoff is already waiting for the user on this window");
    }
    return this.using(run, target, async () => {
      this.audit(run, target, { type: "handoff", message });
      // The user has to see the window to do their part, but not in the middle of a sentence elsewhere.
      if ((await this.hooks.idleMs()) > AWAY_MS) {
        await this.drive(run, "bring_to_front", windowArgs(target));
      }
      // Without a banner to press Continue on, the agent has to ask the user itself.
      if (!this.overlay.handoff(windowId, message)) return { status: "handoff", message };
      const ended = new Promise<HandoffEnd>((resolve) => this.handoffs.set(windowId, resolve));
      try {
        const timeout = pause(num(args.timeout_ms) ?? HANDOFF_MS, run.signal);
        const end = (await Promise.race([ended, timeout])) ?? "timed_out";
        return {
          status: "ok",
          result: end === "continued" ? { continued: true } : { continued: false, [end]: true },
        };
      } finally {
        this.handoffs.delete(windowId);
        this.overlay.handoff(windowId);
      }
    });
  }

  private async session(run: Run, args: Args): Promise<ToolOutcome> {
    const { threadId } = run.caller;
    if (args.action === "status") {
      return {
        status: "ok",
        result: {
          computer: this.consent.device,
          leases: this.leases.heldBy(threadId),
          pending: this.consent.list().filter((p) => p.threadId === threadId),
        },
      };
    }
    if (args.action === "stop") {
      this.runs.delete(run);
      return { status: "ok", result: await this.stop(threadId) };
    }
    this.control.releaseThread(threadId);
    return { status: "ok", result: { released: this.leases.release(threadId) } };
  }

  // Steps

  /**
   * Runs steps in order until one fails. The cursor goes to each step's target first, and the step runs as it arrives. In a
   * window nobody can see there is no cursor to wait for.
   */
  private async runSteps(
    run: Run,
    target: WindowTarget,
    steps: ReadonlyArray<Step>,
    delayMs = 0,
  ): Promise<StepsOutcome> {
    const { windowId } = target;
    let foreground = false;
    for (const [index, step] of steps.entries()) {
      if (index > 0 && delayMs > 0) await pause(delayMs, run.signal);
      const message = await this.stepMessage(run, target, step);
      const seen = await this.show(run, target, message);
      if (await this.typesPassword(run, target, step)) {
        return { foreground, failure: { index, code: PASSWORD_FIELD, message: PASSWORD_ADVICE } };
      }
      const watch =
        !seen || windowId === undefined ? undefined : this.accompany(target, message, step);
      const settle = index === steps.length - 1;
      try {
        let failure = await this.send(run, target, step, { settle });
        if (failure && needsForeground(failure)) {
          foreground = true;
          failure = await this.inForeground(run, target, async () => {
            // Real clicks are coming: none may land on the bar.
            this.overlay.interactive(false);
            try {
              return await this.send(run, target, step, { settle, inForeground: true });
            } finally {
              this.overlay.interactive(true);
            }
          });
        }
        if (failure) return { foreground, failure: { ...failure, index } };
      } finally {
        watch?.();
        if (windowId !== undefined) this.stream.bump(windowId);
      }
    }
    return { foreground };
  }

  /**
   * Keeps the cursor true while a step runs: along with text that fills one cell or field after another, and otherwise
   * "Still working…" after a while. Returns what ends it.
   */
  private accompany({ pid, windowId }: WindowTarget, message: CursorMessage, step: Step) {
    if (windowId === undefined || pid === undefined) return undefined;
    if (!/[\t\n]./s.test(String(step.args?.text ?? ""))) return this.pointer.stillWorking(windowId);
    let { at } = message;
    let ended = false;
    const follow = async () => {
      for (let quiet = 1; ; quiet++) {
        await pause(FOLLOW_MS);
        const focus = (await this.focus({ pid, windowId })).at ?? at;
        if (ended || !focus) return;
        // Said again now and then, or the cursor would go back to rest.
        if (focus.x === at?.x && focus.y === at.y && quiet * FOLLOW_MS < 400) continue;
        this.pointer.follow(windowId, { ...message, at: (at = focus) });
        quiet = 0;
      }
    };
    void follow();
    return () => {
      ended = true;
    };
  }

  private async send(
    run: Run,
    target: WindowTarget,
    step: Step,
    { settle = false, inForeground = false },
  ): Promise<Failure | undefined> {
    const window = windowArgs(target);
    if (step.tool === "invoke_menu") {
      const delivery_mode = inForeground ? "foreground" : "background";
      const path = step.args?.path;
      return failureOf(await this.drive(run, "invoke_menu", { ...window, path, delivery_mode }));
    }
    return failureOf(
      await this.drive(run, "run_steps", {
        ...window,
        steps: [{ tool: step.tool, args: this.driverArgs(step, settle) }],
        ...(inForeground ? { foreground_fallback: true } : {}),
      }),
    );
  }

  /**
   * Whether a step would type, or paste, into a password field. Asked as the step is about to run: a click, a Tab or the page
   * itself may have moved the keyboard since the agent last looked.
   */
  private async typesPassword(run: Run, target: WindowTarget, step: Step): Promise<boolean> {
    const { pid, windowId } = target;
    if (!usesKeyboard(step) || pid === undefined || windowId === undefined) return false;
    const { element_token: token, role, name } = step.args ?? {};
    if (!spansFields(step)) {
      const known =
        (token ?? role ?? name)
          ? this.memory(run).isPassword(windowId, step.args ?? {})
          : (await this.focus({ pid, windowId })).password;
      if (known !== undefined) return known;
      // Nobody knows what has the keyboard, and a menu command that pastes is rare.
      if (step.tool === "invoke_menu") return false;
    }
    // Then a password field anywhere in the window is one too many. Vixi's own session: a read ends the agent's tokens.
    const look = await this.system("get_window_state", {
      ...windowArgs(target),
      include_screenshot: false,
      tree_format: "both",
      max_elements: 2000,
    });
    if (look.isError) throw new Error(look.text);
    return ((look.data.elements ?? []) as RawElement[]).some(isPasswordField);
  }

  private driverArgs(step: Step, settle: boolean): Args {
    const args: Record<string, unknown> = { ...step.args };
    if (step.tool === "drag") args.duration_ms ??= DRAG_MS;
    // The driver waits about 300 ms after a step for the window to settle. Between steps the next one looks for itself.
    if (this.platform === "darwin" && !settle && step.tool !== "move_cursor") {
      args.post_action_wait ??= "none";
    }
    return args;
  }

  private inForeground<T>(run: Run, target: WindowTarget, burst: () => Promise<T>): Promise<T> {
    if (run.gated) return burst();
    return this.gate.run(
      async () => {
        run.gated = true;
        try {
          return await burst();
        } finally {
          run.gated = false;
        }
      },
      run.signal,
      target,
    );
  }

  /**
   * Input to another window of the very app the user is typing in would move their keys there too: macOS has one key window
   * per app. So that waits for a pause and gives the window back, like anything else that takes the foreground.
   */
  private async besideUser<T>(run: Run, target: WindowTarget, work: () => Promise<T>): Promise<T> {
    const { front } = this.windows;
    const beside = front?.pid === target.pid && front?.windowId !== target.windowId;
    const here = beside && (await this.hooks.idleMs()) < AWAY_MS;
    return here ? this.inForeground(run, target, work) : work();
  }

  /**
   * What the cursor shows for a step, and where: at what the step names, or else at what has the keyboard. In a text area it
   * is the insertion point. When the app does not say what has the keyboard, it is probably where the last click went.
   */
  private async stepMessage(run: Run, target: WindowTarget, step: Step): Promise<CursorMessage> {
    const { pid, windowId, bounds } = target;
    const { tool, args = {} } = step;
    if (windowId === undefined) return describeStep(tool, args, undefined, this.words);
    const memory = this.memory(run);
    const element = memory.element(windowId, args);
    const { at: named, to, last } = memory.target(windowId, tool, args, bounds);
    const area = tool === "type_text" ? element?.area : undefined;
    const asks = ["type_text", "press_key", "hotkey"].includes(tool) && (!named || area);
    const focus = asks && pid !== undefined ? (await this.focus({ pid, windowId })).at : undefined;
    const at = named && !(area && focus && contains(area, focus)) ? named : (focus ?? last);
    return {
      ...describeStep(tool, args, element, this.words),
      ...(at ? { at } : {}),
      ...(to ? { to } : {}),
      ...(tool === "drag" ? { ms: num(args.duration_ms) ?? DRAG_MS } : {}),
    };
  }

  /** Shows a step and waits for its cursor to arrive. Returns whether anyone could see it. */
  private async show(run: Run, target: WindowTarget, message: CursorMessage): Promise<boolean> {
    if (target.windowId === undefined) return false;
    const seen = this.pointer.aim(target.windowId, message, (ms) => pause(ms, run.signal));
    this.stream.bump(target.windowId);
    return seen;
  }

  // Reading a window

  private async read(run: Run, target: WindowTarget, args: Args): Promise<ToolOutcome<Args>> {
    const { windowId } = target;
    const wantsImage = args.screenshot !== false;
    const query = str(args.query);
    const since = args.look_after === true ? undefined : str(args.since);
    const looked =
      windowId === undefined
        ? undefined
        : this.pointer.look(windowId, wantsImage ? this.words.viewing : this.words.reading);
    let result: DriverResult;
    try {
      result = await this.drive(run, "get_window_state", {
        ...windowArgs(target),
        tree_format: "both",
        include_screenshot: wantsImage,
        ...(wantsImage ? screenshotArgs(args) : {}),
        ...(query ? { query } : {}),
        ...(since ? { since } : {}),
        ...(args.max_elements === undefined ? {} : { max_elements: args.max_elements }),
      });
    } finally {
      looked?.();
    }
    if (result.isError) return fail("driver_error", result.text);
    const { image } = result;
    const error = result.data.screenshot_error as { reason?: string } | undefined;
    if (wantsImage && !image && error?.reason?.includes("direct_capture_consent_required")) {
      return {
        status: "setup_required",
        device: this.consent.device,
        missing: ["screen_recording"],
        actions: setupActions(this.platform, ["screen_recording"]),
      };
    }
    if (windowId !== undefined) {
      const shot = image ? imageSize(image.data) : undefined;
      this.memory(run).record(windowId, result.data, target.bounds, shot);
    }
    return {
      status: "ok",
      result: {
        snapshot_id: result.data.snapshot_id,
        screen_text: wrapScreenText(result.text),
        ...(image ? { screenshot: image } : {}),
      },
    };
  }

  private async fingerprint(run: Run, target: WindowTarget): Promise<string | undefined> {
    const { image } = await this.drive(run, "get_window_state", {
      ...windowArgs(target),
      include_accessibility_tree: false,
      display_only: true,
    });
    return image ? frameHash(image.data) : undefined;
  }

  private memory(run: Run): WindowMemory {
    const { threadId } = run.caller;
    const memory = this.memories.get(threadId) ?? new WindowMemory();
    this.memories.set(threadId, memory);
    return memory;
  }

  // Permission

  /** Blocked app, consent, then for writes the window's lease. Undefined when the call may go on. */
  private refuse(
    run: Run,
    target: WindowTarget,
    operation: string,
    write: boolean,
  ): ToolOutcome | undefined {
    if (isBlockedApp(target)) return blocked(target.name);
    const reason = isProtectedApp(target) ? "protected_app" : "control_app";
    const asked = this.ask(run, target, operation, reason);
    if (asked || !write) return asked;
    const lease = this.leases.acquire(leaseKey(target.appId, target.windowId), run.caller.threadId);
    return lease.ok
      ? undefined
      : fail("lease_busy", "another agent is using this window: pick another one, or try later");
  }

  /** What is wrong with some steps before any of them runs. Pixels and tokens are good only for the read they came from. */
  private refuseSteps(
    run: Run,
    { windowId }: WindowTarget,
    steps: ReadonlyArray<Step>,
  ): ToolOutcome | undefined {
    if (windowId === undefined) return undefined;
    const memory = this.memory(run);
    const all = steps.map((step) => ({ ...step, args: step.args ?? {} }));
    const byPixel = all.some(({ args }) => args.x !== undefined || args.from_x !== undefined);
    if (byPixel && !memory.shot(windowId)) return NO_SCREENSHOT;
    if (all.some(({ args }) => memory.isOutdated(windowId, args))) return OLD_TOKENS;
    return all.some((step) => usesKeyboard(step) && memory.isPassword(windowId, step.args))
      ? { status: "handoff", message: PASSWORD_ADVICE }
      : undefined;
  }

  private ask(
    run: Run,
    target: WindowTarget,
    operation: string,
    reason: ConsentReason,
  ): ToolOutcome | undefined {
    const { threadId, autoApprove } = run.caller;
    return this.consent.check({
      threadId,
      appId: target.appId,
      appName: target.name,
      ...(target.windowId === undefined ? {} : { windowId: target.windowId }),
      operation,
      reason,
      ...(autoApprove === undefined ? {} : { autoApprove }),
    });
  }

  private audit(run: Run, target: WindowTarget, entry: { type: string } & Args): void {
    const { appId, windowId } = target;
    this.consent.audit({ threadId: run.caller.threadId, appId, windowId, ...entry });
  }

  // The window while a call uses it

  /** Runs work on a window with Vixi's outline and controls on it, unless the user holds the window. */
  private async using<T>(
    run: Run,
    target: WindowTarget,
    work: () => Promise<ToolOutcome<T>>,
  ): Promise<ToolOutcome<T>> {
    const { windowId } = target;
    if (windowId === undefined) return work();
    const refusal = this.control.refusal(windowId);
    if (refusal) return refusal;
    run.windowId = windowId;
    this.control.enter(windowId, target.name, run.caller.threadId);
    try {
      return await work();
    } finally {
      this.control.leave(windowId, run.caller.threadId);
    }
  }

  private onOverlay(event: OverlayEvent): void {
    if (event.event === "disconnected") return this.control.redraw();
    const { windowId } = event;
    if (event.event === "window_closed") {
      this.handoffs.get(windowId)?.("window_closed");
      this.control.release(windowId);
      this.pointer.forget(windowId);
      for (const memory of this.memories.values()) memory.forget(windowId);
      return;
    }
    switch (event.action) {
      case "stop":
      case "takeover":
        this.control.take(windowId, event.action === "stop" ? "stopped" : "takeover");
        for (const run of this.runs) {
          if (run.windowId === windowId) run.abort(event.action === "takeover" && TAKEN_OVER);
        }
        if (event.action === "takeover") this.bringForward(windowId);
        return;
      case "handback":
        return this.control.handBack(windowId);
      case "dismiss":
        return this.control.release(windowId);
      case "handoff_continue":
        return this.handoffs.get(windowId)?.("continued");
    }
  }

  private bringForward(windowId: number): void {
    const target = this.windows.known(windowId);
    if (target) void this.system("bring_to_front", windowArgs(target)).catch(() => undefined);
  }

  // Driver

  private async drive(run: Run, tool: string, args: Args): Promise<DriverResult> {
    const { threadId } = run.caller;
    const driver = await this.drivers.get(threadId);
    const session = threadId.slice(0, 64);
    const result = await driver.call(tool, { ...args, session }, { signal: run.signal });
    if (run.signal.aborted) throw new DriverTransportError("aborted", "stopped");
    return result;
  }

  /** A call of Vixi's own, for no agent in particular. */
  private async system(tool: string, args: Args): Promise<DriverResult> {
    return (await this.drivers.get(SYSTEM)).call(tool, { ...args, session: SYSTEM });
  }

  private foregroundHooks(): ForegroundHooks {
    return {
      idleMs: macIdleMs,
      wait: pause,
      frontmost: async () => {
        await this.windows.list();
        return this.windows.front;
      },
      restore: async (front) => {
        await this.system("bring_to_front", windowArgs(front));
      },
    };
  }

  // Live view

  private async captureWindow(windowId: number): Promise<CapturedFrame | undefined> {
    if (!this.windows.known(windowId)) await this.windows.list().catch(() => undefined);
    const target = this.windows.known(windowId);
    if (!target || isBlockedApp(target) || isProtectedApp(target)) return undefined;
    const { image } = await this.system("get_window_state", {
      ...windowArgs(target),
      include_accessibility_tree: false,
      display_only: true,
      ...screenshotArgs({}),
    });
    if (!image) return undefined;
    const mime = image.mime.includes("jpeg") ? "image/jpeg" : "image/png";
    return { mime, data: image.data, ...imageSize(image.data) };
  }

  private streamCursor(windowId: number): StreamFrame["cursor"] {
    const shown = this.pointer.shown(windowId);
    if (!shown) return undefined;
    const bounds = this.windows.known(windowId)?.bounds;
    const { at, to, action, label, live, up, seq } = shown;
    return {
      ...(at ? { x: at.x, y: at.y } : {}),
      ...(to ? { toX: to.x, toY: to.y } : {}),
      ...(bounds ? { winWidth: bounds.width, winHeight: bounds.height } : {}),
      ...(action === "scroll" ? { dir: up ? "up" : "down" } : {}),
      ...(live ? { live } : {}),
      action,
      label,
      seq,
    };
  }
}

const NO_SCREENSHOT = fail(
  "stale_observation",
  "x and y are pixels of the last screenshot you read of this window: call computer_observe first",
);

const OLD_TOKENS = fail(
  "stale_observation",
  "these element tokens are not from the latest read of this window: call computer_observe first",
);

const PASSWORD_FIELD = "password_field";
const PASSWORD_ADVICE =
  "This goes to a password field, or the window has one and does not say what has the keyboard. Passwords are for the user to type: call computer_handoff. If you mean another field, name it with element_token.";

const windowArgs = ({ pid, windowId }: Front): Args => ({
  ...(pid === undefined ? {} : { pid }),
  ...(windowId === undefined ? {} : { window_id: windowId }),
});

function screenshotArgs(args: Args): Args {
  const cap = num(args.max_dimension);
  return args.high_res === true
    ? { screenshot_format: "png", max_image_dimension: cap ?? 0 }
    : { screenshot_format: "jpeg", screenshot_quality: 75, max_image_dimension: cap ?? 1280 };
}

function pause(ms: number, signal?: AbortSignal): Promise<undefined> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(new DriverTransportError("aborted", "stopped"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve(undefined);
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Milliseconds since the user last touched the keyboard or mouse. Unknown counts as now, so that nothing barges in. */
async function macIdleMs(): Promise<number> {
  if (process.platform !== "darwin") return 0;
  try {
    const { stdout } = await execFile("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"], {
      timeout: 2000,
    });
    return Number(/"HIDIdleTime" = (\d+)/.exec(stdout)?.[1] ?? 0) / 1e6;
  } catch {
    return 0;
  }
}
