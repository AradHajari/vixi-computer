// One call of a computer_* tool from start to end, and what the user's buttons and the live view do. The work itself is in
// apps.ts, reader.ts, steps.ts and handoff.ts, on the desk they share (desk.ts).
import { Apps } from "./apps.ts";
import { Canvas } from "./canvas.ts";
import { healthFromDriver, setupActions, setupOutcome } from "./consent.ts";
import {
  Desk,
  SYSTEM,
  fail,
  newRun,
  num,
  refusePrivate,
  str,
  type Args,
  type DeskOptions,
  type Run,
} from "./desk.ts";
import type { DriverResult } from "./driver/mcpStdio.ts";
import { busyWindow } from "./driver/results.ts";
import { Handoffs } from "./handoff.ts";
import { TAKEN_OVER, UserActiveError, type LeaseTable } from "./leases.ts";
import type { OverlayEvent } from "./overlay.ts";
import { isBlockedApp, isProtectedApp, isSensitiveBlocked } from "./policy.ts";
import { orStopped, pause } from "./presence.ts";
import { kindOf, privateInTitle } from "./private.ts";
import {
  Refused,
  type CallerContext,
  type ComputerToolName,
  type ErrorCode,
  type Read,
  type HealthReport,
  type StreamFrame,
  type ToolOutcome,
} from "./protocol.ts";
import { Reader, WindowGone, together, type Reading } from "./reader.ts";
import { PASSWORD_FIELD, StepRunner, type StepsOutcome } from "./steps.ts";
import { StreamHub, type CapturedFrame } from "./stream.ts";
import { stepsOf, validateToolArgs } from "./tools.ts";
import { Views, type Camera } from "./views.ts";
import { imageSize } from "./windowMemory.ts";
import { blocked, type AppWindow } from "./windows.ts";

const HEALTH_OK_TTL_MS = 60_000;
/** How long a step without a visible effect gets to have one after all. */
const LATE_MS = 250;

const USES_WINDOWS: ReadonlySet<ComputerToolName> = new Set([
  "computer_observe",
  "computer_act",
  "computer_app",
]);

export interface EngineOptions extends DeskOptions {
  readonly streamScheduler?: ConstructorParameters<typeof StreamHub>[0]["scheduler"];
  /** Reload user-blocked apps (blocked.json) before live stream capture. */
  readonly reloadBlocked?: () => void;
  /** Takes the pictures of the live preview. There is none without it. */
  readonly camera?: Camera;
}

export class ComputerEngine {
  readonly stream: StreamHub;
  readonly views: Views;
  private readonly desk: Desk;
  private readonly reader: Reader;
  private readonly apps: Apps;
  private readonly steps: StepRunner;
  private readonly handoffs: Handoffs;
  private readonly reloadBlocked: (() => void) | undefined;
  /** The calls under way, with their ids. */
  private readonly runs = new Map<Run, string | undefined>();
  private readonly actQueues = new Map<string, Promise<void>>();
  private healthyUntil = 0;

  constructor(options: EngineOptions) {
    this.reloadBlocked = options.reloadBlocked;
    this.stream = new StreamHub({
      capture: (windowId) => this.captureWindow(windowId),
      cursorFor: (windowId) => this.streamCursor(windowId),
      ...(options.streamScheduler ? { scheduler: options.streamScheduler } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    this.desk = new Desk(options, {
      isWatching: (windowId) => this.stream.isWatching(windowId) || this.views.isWatching(windowId),
      bump: (windowId) => this.stream.bump(windowId),
    });
    this.reader = new Reader(this.desk);
    this.apps = new Apps(this.desk, this.reader);
    this.steps = new StepRunner(this.desk, this.reader, new Canvas(this.desk, this.reader));
    this.handoffs = new Handoffs(this.desk);
    this.views = new Views(
      this.desk,
      this.reader,
      this.handoffs,
      options.camera,
      options.reloadBlocked,
    );
    this.desk.overlay.onEvent((event) => this.onOverlay(event));
  }

  get leases(): LeaseTable {
    return this.desk.leases;
  }

  async health(signal?: AbortSignal): Promise<HealthReport> {
    const report = await this.driverHealth(signal);
    if (report.platform !== "linux" || !report.ok) return report;
    const display = await this.desk.linuxDisplay();
    if (!display) {
      return {
        ...report,
        ok: false,
        missing: ["display"],
        actions: setupActions("linux", ["display"]),
      };
    }
    if (display === "wayland") {
      return {
        ...report,
        limitation:
          "Only X11 apps running through XWayland are visible. Use an X11 session for desktop access.",
      };
    }
    return report;
  }

  private async driverHealth(signal?: AbortSignal): Promise<HealthReport> {
    const { platform, drivers, now } = this.desk;
    let report: HealthReport = { platform, ok: false, missing: ["driver"] };
    try {
      const driver = await drivers.get(SYSTEM);
      const result = await driver.call("health_report", {}, signal ? { signal } : undefined);
      // A structured permissions_pending refusal may also set MCP isError.
      const health = healthFromDriver(result.data, platform);
      if (!result.isError || !health.ok) report = health;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    this.healthyUntil = report.ok ? now() + HEALTH_OK_TTL_MS : 0;
    return { ...report, actions: setupActions(report.platform, report.missing) };
  }

  /** `id` is what `cancel` knows the call by. */
  async call(
    name: ComputerToolName,
    args: Args,
    caller: CallerContext,
    id?: string,
  ): Promise<ToolOutcome> {
    const problem = validateToolArgs(name, args);
    if (problem) return fail("invalid", problem);
    // Status and release finish synchronously. A pipelined Stop must not count them as cancelled work.
    if (name === "computer_session") return this.session(caller.threadId, args);
    const run = newRun(caller);
    this.runs.set(run, id);
    try {
      return await this.dispatch(run, name, args);
    } catch (error) {
      if (run.signal.aborted) {
        const refusals = [...run.held].flatMap((id) => this.desk.control.refusal(id) ?? []);
        return refusals[0] ?? fail("stopped", "stopped by the user");
      }
      if (error instanceof Refused) return error.outcome;
      if (error instanceof UserActiveError) return fail("user_active", error.message);
      return fail("driver_error", error instanceof Error ? error.message : String(error));
    } finally {
      this.runs.delete(run);
      this.desk.release(run);
    }
  }

  private async dispatch(
    run: Run,
    name: Exclude<ComputerToolName, "computer_session">,
    args: Args,
  ): Promise<ToolOutcome> {
    if (this.desk.now() >= this.healthyUntil) {
      const setup = setupOutcome(this.desk.consent.device, await this.driverHealth(run.signal));
      if (setup) return setup;
    }
    if (USES_WINDOWS.has(name) || name === "computer_clipboard" || this.desk.platform === "linux") {
      await this.desk.requireDisplay(args.full_screen === true);
    }
    run.signal.throwIfAborted();
    switch (name) {
      case "computer_list":
        return this.apps.list(str(args.app));
      case "computer_observe":
        return args.full_screen === true ? this.observeScreen(run, args) : this.observe(run, args);
      case "computer_act":
        return this.serializeAct(run, () => this.act(run, args));
      case "computer_app":
        return this.apps.act(run, args);
      case "computer_clipboard":
        return this.clipboard(run, args);
      case "computer_handoff":
        return this.handoffs.wait(run, args);
    }
  }

  /** Cancels one call of a thread, which goes on otherwise. */
  cancel(threadId: string, id: string): void {
    for (const [run, own] of this.runs) {
      if (run.caller.threadId === threadId && own === id) run.abort();
    }
  }

  /** Cancels a thread's calls, or everyone's, and lets go of its windows, leases and grants. */
  async stop(threadId?: string): Promise<{ cancelled: number; released: number }> {
    const { consent, control, leases, memories, drivers } = this.desk;
    const mine = [...this.runs.keys()].filter(
      (run) => threadId === undefined || run.caller.threadId === threadId,
    );
    for (const run of mine) run.abort();
    const released = leases.release(threadId);
    control.releaseThread(threadId);
    if (threadId === undefined) {
      memories.clear();
      consent.dropAll();
      await drivers.close();
    } else {
      memories.delete(threadId);
      consent.dropThread(threadId);
      await drivers.close(threadId);
    }
    consent.audit({ type: "stop", threadId: threadId ?? "*", cancelled: mine.length, released });
    return { cancelled: mine.length, released };
  }

  // Tools

  private async observe(run: Run, args: Args): Promise<ToolOutcome> {
    const { desk } = this;
    const windows = await desk.windowsOf(args);
    desk.take(run, windows, "observe", false);
    const readings: Reading[] = [];
    for (const window of windows) {
      readings.push(await this.reader.look(run, window, lookOf(args)));
      desk.audit(run, window, { type: "observe" });
    }
    return { status: "ok", result: together(readings) };
  }

  private async observeScreen(run: Run, args: Args): Promise<ToolOutcome> {
    const { desk } = this;
    const desktop = { appId: "desktop", name: "desktop" };
    const spent = new Map<string, number>();
    desk.requireConsent(run, desktop, "full_screen", "full_screen", spent);
    const refuseSensitive = async () => {
      await desk.requireDisplay(true);
      const { shown } = await desk.windows.listSnapshot();
      for (const window of shown) {
        refusePrivate(window, privateInTitle(window, window.title));
        if (isSensitiveBlocked(window)) throw new Refused(blocked(window.name));
      }
      for (const app of await desk.onScreen()) {
        if (isSensitiveBlocked(app)) throw new Refused(blocked(app.name ?? app.appId));
      }
      // Inspect visible windows so Finder previews, browser/editor private tabs, and attached documents block full_screen too.
      for (const window of shown) {
        if (desk.platform !== "linux" && kindOf(window) === "letters") {
          await this.reader.checkBeforeStep(window, { signal: run.signal });
          continue;
        }
        await this.reader.checkWindow(window, { signal: run.signal });
      }
    };
    let shot: DriverResult;
    try {
      await refuseSensitive();
      // Always a PNG: the driver refuses to be told a format here.
      shot = await desk.drive(run, "get_desktop_state", {
        max_image_dimension: args.high_res === true ? 0 : 1280,
      });
      // A prompt may have come up while the picture was taken.
      await refuseSensitive();
    } catch (error) {
      // Stop takes an approval away, and it stays away.
      if (!run.signal.aborted) desk.consent.giveBack(spent);
      throw error;
    }
    const { isError, text, image } = shot;
    if (isError || !image) return fail("driver_error", text || "No picture was returned.");
    desk.consent.audit({ type: "observe", threadId: run.caller.threadId, appId: "desktop" });
    return { status: "ok", result: { screenshots: [image] } };
  }

  /** Serializes `computer_act` per thread so concurrent calls from one agent never interleave, while Stop aborts queued calls immediately. */
  private async serializeAct<T>(run: Run, work: () => Promise<T>): Promise<T> {
    const key = run.caller.threadId;
    const prev = this.actQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.actQueues.set(key, tail);
    try {
      await orStopped(prev, run.signal);
      run.signal.throwIfAborted();
      return await work();
    } finally {
      release();
      // Only remove our tail from the map once BOTH earlier calls (`prev`) and our gate have settled.
      void tail.finally(() => {
        if (this.actQueues.get(key) === tail) this.actQueues.delete(key);
      });
    }
  }

  private async act(run: Run, args: Args): Promise<ToolOutcome> {
    const { desk } = this;
    const steps = stepsOf(args.steps);
    // An agent that names something in a dialog means that dialog, not the app's main window.
    const first = this.steps.windowOf(run, steps[0]!);
    const isNamed = args.window_id !== undefined || first === undefined;
    if (isNamed && args.window_id === undefined && args.app === undefined) {
      const gone = `${String(steps[0]!.args.ref)} is not in any window you have read`;
      return fail("stale_observation", `${gone}: call computer_observe`);
    }
    const start = await desk.window(isNamed ? args : { window_id: first });
    const problem = this.steps.problem(run, start, steps);
    if (problem) return refusal(problem);
    const named = this.steps.windowsOf(run, steps).flatMap((id) => desk.windows.known(id) ?? []);
    const windows = [...new Set([start, ...named])];
    desk.take(run, windows, "act", true);

    let outcome: StepsOutcome;
    try {
      outcome = await this.steps.run(run, start, steps, num(args.delay_ms) ?? 0);
    } catch (error) {
      const { lastAction, completedSteps, currentAction } = run;
      if ((lastAction === undefined && completedSteps === 0) || run.signal.aborted) throw error;
      const failedIndex = currentAction;
      const completedCount = completedSteps;
      desk.audit(run, start, {
        type: "act",
        tools: steps.map((step) => step.tool),
        lastAction,
        completedCount,
        ...(failedIndex === undefined ? {} : { failedIndex }),
        ok: false,
      });
      // Do not read any more windows when a safety check interrupted the batch.
      const detail =
        failedIndex === undefined
          ? `${completedCount} step(s) completed, post-step window check failed`
          : `${completedCount} step(s) completed, interrupted at step ${failedIndex}`;
      const progress =
        lastAction !== undefined
          ? `Step ${lastAction} (${steps[lastAction]?.tool}) ran at least in part (${detail}). Check the window before continuing. Do not repeat completed actions.`
          : failedIndex !== undefined
            ? `Step ${failedIndex} (${steps[failedIndex]?.tool}) was interrupted (${detail}). Check the window before continuing. Do not repeat completed actions.`
            : `${completedCount} step(s) completed, but refreshing windows afterwards failed. Check the window before continuing. Do not repeat completed actions.`;
      const partial = {
        completedCount,
        ...(failedIndex === undefined ? {} : { failedIndex }),
      };
      if (error instanceof Refused) {
        const refusal = error.outcome;
        if (refusal.status === "consent_required")
          return { ...refusal, ...partial, noRetry: true, message: progress };
        if (refusal.status === "setup_required")
          return { ...refusal, ...partial, message: progress };
        if (
          refusal.status === "blocked" ||
          refusal.status === "not_found" ||
          refusal.status === "handoff" ||
          refusal.status === "error"
        ) {
          return { ...refusal, ...partial, message: `${progress} ${refusal.message}` };
        }
      }
      if (error instanceof UserActiveError)
        return { ...fail("user_active", `${progress} ${error.message}`), ...partial };
      return { ...fail("driver_error", progress), ...partial };
    }
    const { failure, foreground, used, unverified } = outcome;
    desk.audit(run, start, {
      type: "act",
      tools: steps.map((step) => step.tool),
      windows: used.map((window) => window.windowId),
      foreground,
      ok: !failure,
    });
    const { read: seen, changed } = await this.after(run, start, outcome, args);
    if (!failure) {
      const uncertain = unverified.length > 0 && !changed;
      const note = uncertain
        ? `Note: step ${unverified.join(", ")} was sent without readback verification and the window did not change; verify before repeating.`
        : undefined;
      return {
        status: "ok",
        result: {
          ...(foreground ? { foreground } : {}),
          ...(uncertain ? { unverified, note } : {}),
          ...seen,
        },
      };
    }
    const { index } = failure;
    const reason = this.steps.reason(failure, used.at(-1));
    const which = `step ${index} (${steps[index]?.tool})`;
    const counts = {
      completedCount: index,
      failedIndex: index,
      ...(unverified.length > 0 ? { unverified } : {}),
    };
    if (failure.code === PASSWORD_FIELD) {
      return {
        status: "handoff",
        message: `${which} did not run, ${index} before it did. ${reason}`,
        ...counts,
        seen,
      };
    }
    const message = `${which} failed, ${index} before it ran: ${reason}`;
    return { ...fail(codeOf(failure.code), message), ...counts, seen };
  }

  /** What the agent sees after its steps: what they opened, and what changed in the windows they were in. */
  private async after(
    run: Run,
    start: AppWindow,
    outcome: StepsOutcome,
    args: Args,
  ): Promise<{ readonly read: Read; readonly changed: boolean }> {
    const { desk, reader } = this;
    const { opened, used, failure } = outcome;
    const top = opened.at(-1);
    // A window with a dialog on it has not changed, and one that has closed is gone or no longer on the screen.
    const still = used.flatMap(({ windowId, pid, isShown }) => {
      const window = desk.windows.known(windowId);
      return window && (window.isShown || !isShown) && pid !== top?.pid ? [window] : [];
    });
    const busy = failure && desk.windows.known(busyWindow(failure.message));
    const windows = busy ? [busy] : [...still, ...opened];
    if (windows.length === 0) {
      const main = desk.windows.ofApp(start)[0];
      if (!main) {
        return {
          read: together([{ text: `${start.name} has no window any more`, changed: true }]),
          changed: true,
        };
      }
      windows.push(main);
    }
    const look = { ...lookOf(args), changes: true };
    // The steps have run, so nothing that is wrong with a window they led to may take their answer away.
    const read = async (window: AppWindow): Promise<Reading> => {
      try {
        desk.take(run, [window], "act", false);
        return await reader.read(run, window, look);
      } catch (error) {
        if (run.signal.aborted) throw error;
        if (error instanceof WindowGone) {
          return { text: `window ${window.windowId} has closed`, changed: true, emptied: true };
        }
        if (error instanceof Refused) {
          return { text: `window ${window.windowId}: ${error.reason}`, changed: true };
        }
        return {
          text: `window ${window.windowId}: could not read after action (${error instanceof Error ? error.message : String(error)})`,
          changed: true,
        };
      }
    };
    const readings: Reading[] = [];
    for (const window of windows) {
      let reading = await read(window);
      if (!reading.changed && !failure) {
        await pause(LATE_MS, run.signal);
        reading = await read(window);
      }
      const under = reading.emptied
        ? await outcome.under().catch((error: unknown) => {
            if (run.signal.aborted) throw error;
            return undefined;
          })
        : undefined;
      readings.push(under ? await read(under) : reading);
    }
    // A dialog may take longer to appear than the steps and the reading took.
    const laterWindows =
      failure || top || run.signal.aborted
        ? []
        : await outcome.later().catch((error: unknown) => {
            if (run.signal.aborted) throw error;
            return [];
          });
    for (const late of laterWindows) {
      if (run.signal.aborted) break;
      readings.push(await read(late));
    }
    return { read: together(readings), changed: readings.some((r) => r.changed) };
  }

  private async clipboard(run: Run, args: Args): Promise<ToolOutcome> {
    const { desk } = this;
    const action = args.action as "read" | "write";
    const clipboard = { appId: "clipboard", name: "clipboard" };
    desk.requireConsent(run, clipboard, `clipboard:${action}`, "clipboard");
    const { isError, text, data } =
      action === "write"
        ? await desk.drive(run, "clipboard_write", { text: args.text })
        : await desk.drive(run, "clipboard_read", { include_text: true });
    desk.audit(run, clipboard, { type: "clipboard", action, ok: !isError });
    if (isError) return fail("driver_error", text);
    if (action === "write") return { status: "ok", result: {} };
    const value = typeof data.text === "string" ? data.text : text;
    return { status: "ok", result: together([{ text: value, changed: true }]) };
  }

  private async session(threadId: string, args: Args): Promise<ToolOutcome> {
    const { consent, leases, control } = this.desk;
    if (args.action === "status") {
      return {
        status: "ok",
        result: {
          computer: consent.device,
          leases: leases.heldBy(threadId),
          pending: consent.list().filter((p) => p.threadId === threadId),
        },
      };
    }
    if (args.action === "stop") {
      return { status: "ok", result: await this.stop(threadId) };
    }
    control.releaseThread(threadId);
    return { status: "ok", result: { released: leases.release(threadId) } };
  }

  // The user's buttons

  private onOverlay(event: OverlayEvent): void {
    const { control } = this.desk;
    if (event.event === "disconnected") {
      control.redraw();
      return this.handoffs.redraw();
    }
    if (event.event === "float_button") return;
    const { windowId } = event;
    if (event.event === "window_closed") {
      this.handoffs.end(windowId, "window_closed");
      this.views.close(windowId);
      control.release(windowId);
      return this.desk.forget(windowId);
    }
    switch (event.action) {
      case "stop":
      case "takeover":
        control.take(windowId, event.action === "stop" ? "stopped" : "takeover");
        for (const run of this.runs.keys()) {
          if (run.held.has(windowId)) run.abort(event.action === "takeover" && TAKEN_OVER);
        }
        if (event.action === "takeover") void this.desk.bringForward(windowId);
        return;
      case "handback":
        return control.handBack(windowId);
      case "dismiss":
        return control.release(windowId);
      case "handoff_continue":
        return this.handoffs.end(windowId, "continued");
    }
  }

  // Live view

  private async captureWindow(windowId: number): Promise<CapturedFrame | undefined> {
    const { windows, control } = this.desk;
    const available = () => !control.refusal(windowId) && !this.handoffs.waitingFor(windowId);
    if (!available()) return undefined;
    // Reload user blocklist before every stream capture so adding an app to blocked.json ends active streams immediately.
    this.reloadBlocked?.();
    await this.desk.requireDisplay();
    const { shown } = await windows.listSnapshot();
    const window = shown.find((w) => w.windowId === windowId);
    if (!window || isBlockedApp(window) || isProtectedApp(window)) return undefined;
    refusePrivate(window, privateInTitle(window, window.title));
    const { image } = await this.reader.checkWindow(window, { picture: true });
    await this.desk.requireDisplay();
    if (!image || !available() || windows.known(windowId)?.pid !== window.pid) return undefined;
    const mime = image.mime.includes("jpeg") ? "image/jpeg" : "image/png";
    return { pid: window.pid, mime, data: image.data, ...imageSize(image.data) };
  }

  private streamCursor(windowId: number): StreamFrame["cursor"] {
    const shown = this.desk.pointer.shown(windowId);
    if (!shown) return undefined;
    const bounds = this.desk.windows.known(windowId)?.bounds;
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

const lookOf = (args: Args) => ({
  screenshot: args.high_res === true || (args.screenshot as boolean | undefined),
  highRes: args.high_res === true,
  query: str(args.query),
  maxChars: num(args.max_chars),
  changes: args.changes === true,
});

const CODES: ReadonlySet<string> = new Set<ErrorCode>([
  "invalid",
  "no_visible_change",
  "stale_observation",
  "user_active",
]);
const codeOf = (code: string) => (CODES.has(code) ? (code as ErrorCode) : "driver_error");

const refusal = ({ code, message }: { code: string; message: string }): ToolOutcome =>
  code === PASSWORD_FIELD
    ? { status: "handoff", message }
    : code === "not_found"
      ? { status: "not_found", message }
      : fail(codeOf(code), message);
