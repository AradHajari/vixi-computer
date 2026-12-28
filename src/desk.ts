// What every tool works with: the driver, the windows and who may use them, and the cursor the user sees in them.
import type { Dock, Focus, WindowProbe } from "./appClient.ts";
import type { Place } from "./closings.ts";
import { setupActions, type ConsentStore } from "./consent.ts";
import { WindowControl } from "./control.ts";
import { linuxDisplay } from "./driver/linux.ts";
import {
  DriverTransportError,
  type DriverCallOptions,
  type DriverResult,
  type Drivers,
} from "./driver/mcpStdio.ts";
import { FrontGuard, type GuardedApp, type Holds } from "./frontGuard.ts";
import {
  ForegroundGate,
  LeaseTable,
  leaseKey,
  type ForegroundHooks,
  type Front,
  UserActiveError,
} from "./leases.ts";
import { noOverlay, type CursorMessage, type Overlay, type WindowPoint } from "./overlay.ts";
import { PenError, type Pen } from "./pen.ts";
import { Pointer } from "./pointer.ts";
import { isBlockedApp, isProtectedApp, type AppIdentity } from "./policy.ts";
import { orStopped, pause, Turns } from "./presence.ts";
import { privateInTitle } from "./private.ts";
import {
  Refused,
  type CallerContext,
  type ConsentReason,
  type ErrorCode,
  type HealthReport,
  type ToolOutcome,
} from "./protocol.ts";
import { redactSecrets } from "./redact.ts";
import type { StreamHub } from "./stream.ts";
import { WindowDirectory, blocked, type AppWindow, type Target } from "./windows.ts";
import { WindowMemory } from "./windowMemory.ts";
import { ENGLISH, type Words } from "./words.ts";

export type Args = Readonly<Record<string, unknown>>;

/** The driver session of Vixi's own calls: listings, the live view, bringing a window forward. */
export const SYSTEM = "vixi";
/** How long a window may take to come to the front. */
const RAISE_MS = 1000;
/** How long its app may have the front for that. A minimized one takes the longest. */
const FORWARD_MS = 3000;

export const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export const fail = (
  code: ErrorCode,
  message: string,
): Extract<ToolOutcome, { status: "error" }> => ({
  status: "error",
  code,
  message: redactSecrets(message),
});

export const windowArgs = ({ pid, windowId }: Front): Args => ({
  ...(pid === undefined ? {} : { pid }),
  ...(windowId === undefined ? {} : { window_id: windowId }),
});

/** A window with a private file open is neither read nor worked in, and has no picture taken. */
export function refusePrivate({ windowId }: AppWindow, file: string | undefined): void {
  if (file === undefined) return;
  const message = `window ${windowId} shows a private file (keys, passwords or settings such as .env), which Vixi does not open to agents: go on without it, or ask the user`;
  throw new Refused({ status: "blocked", message });
}

/** One tool call. Stop, Take over or the client going away aborts it, wherever it is. */
export interface Run {
  readonly caller: CallerContext;
  readonly startedAt: number;
  readonly signal: AbortSignal;
  readonly abort: (reason?: unknown) => void;
  /** The windows it uses, until it ends. */
  readonly held: Set<number>;
  /** The apps the user or the settings let it into, asked once for the whole call. */
  readonly admitted: Set<string>;
  /** A step may expand into several actions. Even a partial step must not be replayed. */
  lastAction?: number;
  /** Index of the original step currently being checked or executed. */
  currentAction?: number;
  /** Count of original steps that have fully completed in this batch. */
  completedSteps: number;
  /** The apps it keeps behind the user's, once they are. */
  readonly kept: Map<string, Promise<() => void>>;
}

export const newRun = (caller: CallerContext): Run => {
  const controller = new AbortController();
  return {
    caller,
    startedAt: Date.now(),
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    held: new Set(),
    admitted: new Set(),
    completedSteps: 0,
    kept: new Map(),
  };
};

export interface DeskOptions {
  readonly drivers: Drivers;
  readonly consent: ConsentStore;
  readonly overlay?: Overlay;
  readonly pen?: Pen;
  readonly focus?: (window: { pid: number; windowId: number }) => Promise<Focus>;
  readonly windowState?: (
    window: { pid: number; windowId: number; inspect?: boolean; skipTableCells?: boolean },
    signal?: AbortSignal,
  ) => Promise<WindowProbe | undefined>;
  readonly coverAt?: (
    window: { pid: number; windowId: number; at: WindowPoint; anyAbove?: boolean },
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly makeKey?: (window: { pid: number; windowId: number; again?: boolean }) => Promise<void>;
  /** The address of the spreadsheet cell at a point of a window, if the app says so. */
  readonly cellAt?: (
    window: { pid: number; windowId: number },
    at: WindowPoint,
  ) => Promise<string | undefined>;
  readonly holds?: Holds;
  readonly dock?: Dock;
  /** The apps with something on the screen, also where the driver lists no window of theirs. */
  readonly onScreen?: () => Promise<ReadonlyArray<AppIdentity>>;
  /** Whether the lock screen is there. */
  readonly isLocked?: () => Promise<boolean>;
  readonly linuxDisplay?: () => Promise<"x11" | "wayland" | undefined>;
  readonly platform?: HealthReport["platform"];
  /** What the cursor says, in the user's language. */
  readonly words?: Words;
  readonly now?: () => number;
  readonly foreground?: Partial<ForegroundHooks>;
  /** Whether foreground takeover is allowed (requires idle detection, key holding, and focus restoration). */
  readonly canForeground?: boolean;
}

export class Desk {
  readonly drivers: Drivers;
  readonly consent: ConsentStore;
  readonly overlay: Overlay;
  readonly pen: Pen | undefined;
  readonly focus: NonNullable<DeskOptions["focus"]>;
  readonly windowState: DeskOptions["windowState"];
  readonly coverAt: DeskOptions["coverAt"];
  /** The processes that have said what has their keyboard. Some never do. */
  readonly telling = new Set<number>();
  readonly makeKey: NonNullable<DeskOptions["makeKey"]>;
  readonly cellAt: NonNullable<DeskOptions["cellAt"]>;
  readonly dock: Dock | undefined;
  readonly onScreen: NonNullable<DeskOptions["onScreen"]>;
  private readonly isLocked: () => Promise<boolean>;
  private readonly hasNativeFront: boolean;
  readonly linuxDisplay: NonNullable<DeskOptions["linuxDisplay"]>;
  readonly canForeground: boolean;
  readonly platform: HealthReport["platform"];
  readonly words: Words;
  readonly now: () => number;
  readonly leases: LeaseTable;
  readonly control: WindowControl;
  readonly pointer: Pointer;
  readonly windows: WindowDirectory;
  readonly hooks: ForegroundHooks;
  readonly memories = new Map<string, WindowMemory>();
  /** Who else has something of a window, and hears first when it is closed, or let go of. */
  readonly onEnd = new Set<(windowId: number, isClosed: boolean) => void>();
  /** Of Vixi's own input: one at a time gets to the app that sends it. */
  private readonly inputs = new Turns();
  private readonly gate: ForegroundGate;
  private readonly guard: FrontGuard | undefined;
  /** When cua-driver last sent background input to each process (its send-back window lasts ~2 s). */
  private readonly drivenAt = new Map<number, number>();
  private readonly drivenActive = new Map<number, number>();
  private readonly chosenAt = new Map<
    number,
    { readonly at: number; readonly windowId?: number }
  >();
  private readonly chosenRuns = new Map<number, AbortController>();
  /** Remote viewers of the windows: they get a new picture sooner when something happens. */
  private readonly live: Pick<StreamHub, "isWatching" | "bump">;

  constructor(options: DeskOptions, live: Pick<StreamHub, "isWatching" | "bump">) {
    this.live = live;
    this.drivers = options.drivers;
    this.consent = options.consent;
    this.overlay = options.overlay ?? noOverlay;
    this.pen = options.pen;
    this.focus = async (window) => {
      const focus = (await options.focus?.(window)) ?? {};
      if (focus.password !== undefined) this.telling.add(window.pid);
      return focus;
    };
    this.windowState = options.windowState;
    this.coverAt = options.coverAt;
    this.makeKey = options.makeKey ?? (async () => undefined);
    this.cellAt = options.cellAt ?? (async () => undefined);
    this.guard =
      options.holds &&
      new FrontGuard(options.holds, {
        onChosen: (front) => this.onUserChose(front),
        onLeft: (pid) => this.onUserLeft(pid),
      });
    this.dock = options.dock;
    this.onScreen = options.onScreen ?? (async () => []);
    this.isLocked = options.isLocked ?? (async () => false);
    this.hasNativeFront = options.foreground?.frontmost !== undefined;
    this.linuxDisplay = options.linuxDisplay ?? linuxDisplay;
    this.canForeground = options.canForeground ?? true;
    this.platform = options.platform ?? (process.platform as HealthReport["platform"]);
    this.words = options.words ?? ENGLISH;
    this.now = options.now ?? Date.now;
    this.leases = new LeaseTable({ now: this.now });
    // It may be closed then, and opened again with something else in it: the pixels of its last picture mean nothing.
    this.control = new WindowControl(this.overlay, (window, isOver) => {
      this.windows.closings.add(window);
      for (const memory of this.memories.values()) memory.forgetShot(window.windowId);
      if (isOver) this.tellEnd(window.windowId, false);
    });
    this.pointer = new Pointer(this.overlay, (windowId) => live.isWatching(windowId), this.words);
    this.windows = new WindowDirectory((tool) => this.system(tool, {}), this.platform);
    this.windows.onList = (gone) => this.forgetClosed(gone);
    this.hooks = {
      // Unknown counts as now, so that nothing barges in.
      idleMs: async () => 0,
      wait: pause,
      frontmost: async () => {
        await this.windows.list();
        return this.windows.front;
      },
      restore: async (front) => void (await this.system("bring_to_front", windowArgs(front))),
      letForward: async (holdsKeys) => options.holds?.letForward(holdsKeys),
      ...options.foreground,
    };
    this.gate = new ForegroundGate(this.hooks);
  }

  // Driver

  /** Recheck after waits and between actions, even when driver permissions are cached. */
  async requireDisplay(fullScreen = false): Promise<void> {
    if ((this.platform === "darwin" || this.platform === "win32") && (await this.isLocked())) {
      const code = this.platform === "darwin" ? "mac_locked" : "desktop_locked";
      const message =
        this.platform === "darwin"
          ? "This Mac is locked. Unlock it before continuing."
          : "This computer is locked. Unlock it before continuing.";
      throw new Refused(fail(code, message));
    }
    if (this.platform !== "linux") return;
    const display = await this.linuxDisplay();
    if (!display) {
      throw new Refused({
        status: "setup_required",
        device: this.consent.device,
        missing: ["display"],
        actions: setupActions("linux", ["display"]),
      });
    }
    if (fullScreen && display === "wayland") {
      throw new Refused({
        status: "blocked",
        message: "Cannot check all Wayland windows for private content. Request one X11 window.",
      });
    }
  }

  /** Keep the native app alive, and check the keyboard and the window after any wait. */
  usePen(run: Run, window: AppWindow, send: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const guarded = async () => {
      await this.checkKeyboard(window);
      run.signal.throwIfAborted();
      this.checkStillOpen(window);
      const closing = new AbortController();
      const unwatch = this.windows.closings.watch(window, () => closing.abort());
      try {
        await send(AbortSignal.any([run.signal, closing.signal]));
      } catch (error) {
        // It may be this very step that has closed the window. What was left of it had nowhere to go.
        if (closing.signal.aborted && !run.signal.aborted) return;
        if (error instanceof PenError && error.code === "user_active") {
          throw new UserActiveError(error.message);
        }
        throw error;
      } finally {
        unwatch();
      }
    };
    const inTurn = async () => {
      await Promise.all(run.kept.values());
      await this.inputs.take("", run.signal, guarded);
    };
    return orStopped(this.drivers.during(inTurn), run.signal);
  }

  async drive(run: Run, tool: string, args: Args, input?: AppWindow): Promise<DriverResult> {
    run.signal.throwIfAborted();
    const { threadId } = run.caller;
    const session = threadId.slice(0, 64);
    await Promise.all(run.kept.values());
    const command = { ...args, ...(input && windowArgs(input)), session };
    if (input) {
      this.drivenAt.set(input.pid, this.now());
      this.drivenActive.set(input.pid, (this.drivenActive.get(input.pid) ?? 0) + 1);
    }
    try {
      const result = await this.ask(threadId, tool, command, {
        signal: run.signal,
        ...(input && {
          beforeSend: async () => {
            await this.checkKeyboard(input);
            this.checkStillOpen(input);
          },
        }),
      });
      if (run.signal.aborted) throw new DriverTransportError("aborted", "stopped");
      return result;
    } finally {
      if (input) {
        this.drivenAt.set(input.pid, this.now());
        const remaining = (this.drivenActive.get(input.pid) ?? 1) - 1;
        if (remaining > 0) this.drivenActive.set(input.pid, remaining);
        else this.drivenActive.delete(input.pid);
      }
    }
  }

  /** Disarms cua-driver's ~2 s send-back guard when the user switches to an app the driver just worked in. */
  private onUserChose(front: Front): void {
    const { pid } = front;
    if (pid === undefined) return;
    const now = this.now();
    const driven = this.drivenAt.get(pid);
    const active = (this.drivenActive.get(pid) ?? 0) > 0;
    if (!active && (driven === undefined || now - driven > 5000)) return;
    const prev = this.chosenAt.get(pid);
    if (prev && prev.windowId === front.windowId && now - prev.at < 150) return;
    this.chosenAt.set(pid, {
      at: now,
      ...(front.windowId === undefined ? {} : { windowId: front.windowId }),
    });
    this.chosenRuns.get(pid)?.abort();
    const controller = new AbortController();
    this.chosenRuns.set(pid, controller);
    void this.system("bring_to_front", windowArgs(front), {
      signal: controller.signal,
      beforeSend: async () => {
        const current = await this.hooks.frontmost();
        if (
          current?.pid !== pid ||
          (front.windowId !== undefined && current.windowId !== front.windowId)
        ) {
          throw new UserActiveError("user switched away");
        }
      },
    })
      .catch(() => undefined)
      .finally(() => {
        if (this.chosenRuns.get(pid) === controller) this.chosenRuns.delete(pid);
      });
  }

  /** Cancels any queued or in-flight disarm call once the user clicks away from that app. */
  private onUserLeft(pid: number): void {
    const running = this.chosenRuns.get(pid);
    if (!running) return;
    this.chosenRuns.delete(pid);
    running.abort();
  }

  /** A call of Vixi's own, for no agent in particular. */
  system(tool: string, args: Args, options?: DriverCallOptions): Promise<DriverResult> {
    return this.ask(SYSTEM, tool, { ...args, session: SYSTEM }, options);
  }

  private async ask(session: string, tool: string, args: Args, options?: DriverCallOptions) {
    const call = async () => (await this.drivers.get(session)).call(tool, args, options);
    return call().catch((error: unknown) => {
      // The driver was started again between getting hold of it and calling it.
      if (error instanceof DriverTransportError && error.code === "unsent") return call();
      throw error;
    });
  }

  // Windows and permission

  memory({ caller: { threadId } }: Run): WindowMemory {
    const memory = this.memories.get(threadId) ?? new WindowMemory();
    this.memories.set(threadId, memory);
    return memory;
  }

  /** The windows a call names, or its app's main window. */
  async windowsOf(args: Args): Promise<AppWindow[]> {
    const targets = await this.windows.resolve(args);
    return targets.map((target) => {
      const window = this.windows.known(target.windowId);
      if (window) return window;
      throw new Refused({
        status: "not_found",
        message: `${target.name} has no window: computer_app launch opens one`,
      });
    });
  }

  async window(args: Args): Promise<AppWindow> {
    return (await this.windowsOf(args))[0]!;
  }

  /**
   * A window has been closed, whoever says so, and nobody has anything of it any more. Its app may keep it, and open it again
   * with something else in it.
   */
  forget(window: Pick<AppWindow, "windowId" | "pid" | "appId">): void {
    const { windowId, pid, appId } = window;
    this.tellEnd(windowId, true);
    if (this.control.held(windowId)?.pid === pid) this.control.release(windowId);
    for (const memory of this.memories.values())
      memory.keep((one) => one.windowId !== windowId || one.pid !== pid);
    this.pointer.keep((id) => id !== windowId);
    this.leases.release(undefined, leaseKey(appId, windowId));
    this.windows.forget(window);
  }

  private tellEnd(windowId: number, isClosed: boolean): void {
    for (const tell of this.onEnd) tell(windowId, isClosed);
  }

  /** Window ids are used again, and what was known of a closed window must not pass for the next one with its id. */
  private forgetClosed(gone: ReadonlyArray<AppWindow>): void {
    for (const window of gone) this.forget(window);
    // One that is out of sight may be closed: when it is back, the agent has to look at it again.
    for (const memory of this.memories.values()) {
      memory.keep(({ windowId, pid }) => this.windows.known(windowId)?.pid === pid);
    }
    this.pointer.keep((windowId) => this.windows.known(windowId) !== undefined);
    // Prune PID-keyed caches for processes that no longer have any live windows so PID reuse stays clean.
    const livePids = new Set(this.windows.listCached().map((w) => w.pid));
    if (livePids.size > 0) {
      for (const pid of this.telling) if (!livePids.has(pid)) this.telling.delete(pid);
      for (const pid of this.drivenAt.keys()) {
        if (!livePids.has(pid) && !(this.drivenActive.get(pid) ?? 0)) this.drivenAt.delete(pid);
      }
      for (const pid of this.chosenAt.keys()) if (!livePids.has(pid)) this.chosenAt.delete(pid);
    }
  }

  /** Asks the user where that is needed, and throws the question. One-time approvals that it uses up go into `spent`. */
  requireConsent(
    run: Run,
    target: Target,
    operation: string,
    reason: ConsentReason,
    spent?: Map<string, number>,
  ): void {
    run.signal.throwIfAborted();
    const { threadId, autoApprove } = run.caller;
    const check = {
      threadId,
      appId: target.appId,
      appName: target.name,
      ...(target.windowId === undefined ? {} : { windowId: target.windowId }),
      operation,
      reason,
      ...(autoApprove === undefined ? {} : { autoApprove }),
    };
    const asked = this.consent.check(check, spent);
    if (asked) throw new Refused(asked);
  }

  /** Whether the call may touch an app. Protected apps are admitted per window so a single-use grant cannot piggyback. */
  admit(run: Run, target: Target, operation: string, spent?: Map<string, number>): void {
    if (isBlockedApp(target)) throw new Refused(blocked(target.name));
    const isProtected = isProtectedApp(target);
    const key = isProtected ? `${target.appId}#${target.windowId ?? "*"}` : target.appId;
    if (run.admitted.has(key)) return;
    const reason = isProtected ? "protected_app" : "control_app";
    this.requireConsent(run, target, operation, reason, spent);
    run.admitted.add(key);
  }

  /** From now until a while after the call. */
  private keepBehind(run: Run, { appId, pid }: GuardedApp): void {
    const key = `${appId} ${pid ?? ""}`;
    if (this.guard && !run.kept.has(key)) {
      const held = this.guard.keep({ appId, pid });
      // Prevent unhandledRejection if keep() fails before Promise.all(run.kept.values()) awaits it.
      void held.catch(() => undefined);
      run.kept.set(key, held);
    }
  }

  /** Checks that nobody holds the app's windows (Stop/Takeover/write lease) without starting FrontGuard yet. */
  checkApp(run: Run, app: Target, write: boolean): void {
    for (const window of this.windows.ofApp(app)) {
      this.checkFree(run, window, write);
      run.held.add(window.windowId);
    }
  }

  /** Makes sure that nobody else has a window of an app that a call is about to do something to, and lets Stop end the call. */
  claimApp(run: Run, app: Target, write: boolean): void {
    this.checkApp(run, app, write);
    this.keepBehind(run, app);
  }

  /** Why no call may touch a window now, if so. In full screen its toolbar is a window too: that belongs to it. */
  refusal(windowId: number): ReturnType<WindowControl["refusal"]> {
    const { windowId: owner } = this.windows.known(windowId) ?? { windowId };
    const all = [owner, ...this.windows.stripsOf(owner)];
    return all.map((id) => this.control.refusal(id)).find(Boolean);
  }

  /** Whether the user has some window, or for writes another agent. */
  private checkFree(run: Run, { appId, windowId }: AppWindow, write: boolean): void {
    const refusal = this.refusal(windowId);
    if (refusal) throw new Refused(refusal);
    if (!write || this.leases.isFree(leaseKey(appId, windowId), run.caller.threadId)) return;
    throw new Refused(
      fail("lease_busy", "another agent is using this window: pick another one, or try later"),
    );
  }

  /** Takes windows for a call, all or none: Vixi's outline and controls are on them until it ends. */
  take(run: Run, windows: ReadonlyArray<AppWindow>, operation: string, write: boolean): void {
    run.signal.throwIfAborted();
    for (const window of windows) {
      if (isBlockedApp(window)) throw new Refused(blocked(window.name));
      refusePrivate(window, privateInTitle(window, window.title));
      this.checkFree(run, window, write);
    }
    const spent = new Map<string, number>();
    try {
      for (const window of windows) this.admit(run, window, operation, spent);
    } catch (error) {
      // A call that has to ask once more has not used what the user allowed before.
      this.consent.giveBack(spent);
      throw error;
    }
    for (const { appId, pid, name, windowId } of windows) {
      if (write) {
        this.leases.acquire(leaseKey(appId, windowId), run.caller.threadId);
        this.keepBehind(run, { appId, pid });
      }
      run.held.add(windowId);
      this.control.enter({ windowId, pid, appId, name }, run);
    }
  }

  release(run: Run): void {
    for (const windowId of run.held) this.control.leave(windowId, run);
    for (const kept of run.kept.values()) {
      void kept.then(
        (letGo) => letGo(),
        () => undefined,
      );
    }
  }

  audit(run: Run, target: Target, entry: { type: string } & Args): void {
    const { appId, windowId } = target;
    this.consent.audit({ threadId: run.caller.threadId, appId, windowId, ...entry });
  }

  // The user's side of the screen

  /** Shows a step and waits for its cursor to arrive. Returns whether anyone could see it. */
  show(run: Run, { windowId }: AppWindow, message: CursorMessage): Promise<boolean> {
    const seen = this.pointer.aim(run, windowId, message, (ms) => pause(ms, run.signal));
    this.live.bump(windowId);
    return seen;
  }

  /** Something has happened in a window. */
  bump(windowId: number): void {
    this.live.bump(windowId);
  }

  /** Runs something that needs the front, in a pause of the user's. With `stays` the front is not given back. */
  async inForeground<T>(
    run: Run,
    { pid }: Front,
    burst: () => Promise<T>,
    options: { stays?: boolean } = {},
  ): Promise<T> {
    if (!this.canForeground) {
      throw new UserActiveError(
        "foreground focus is disabled to avoid stealing the user's cursor or keyboard",
      );
    }
    return this.gate.run(burst, run.signal, pid === undefined ? [] : [pid], options);
  }

  /**
   * Puts a window in front of everything, for a step whose click goes to whatever is on the screen at that place. Returns
   * whether it came: it must not be clicked if it did not, as another app's window may be there.
   */
  async raise(
    run: Run,
    window: AppWindow,
    points?: WindowPoint | ReadonlyArray<WindowPoint>,
  ): Promise<boolean> {
    const { pid, windowId } = window;
    // By the driver: for a while after a step in the background it sends the app back if anyone else does this.
    const raised = await this.drive(run, "bring_to_front", {}, window);
    if (raised.isError) return false;
    const checkPoints: ReadonlyArray<WindowPoint> =
      points === undefined ? [] : Array.isArray(points) ? points : [points];
    const verifyPointClear = async () => {
      if (checkPoints.length === 0 || !this.coverAt) return true;
      for (const at of checkPoints) {
        if (!(await this.coverAt({ pid, windowId, at, anyAbove: true }, run.signal))) return false;
      }
      return true;
    };
    for (const until = this.now() + RAISE_MS; ;) {
      const front = await this.hooks.frontmost();
      if (!front) {
        if (this.now() >= until) return false;
        await pause(20, run.signal);
        continue;
      }
      if (front.pid === pid && front.windowId === windowId) return verifyPointClear();
      // A sheet of the window's own may stay above it, so tolerate unknown/modal windowId for the same pid,
      // but never accept a different layer-0 window of the same app.
      if (this.now() >= until) {
        if (front.pid !== pid) return false;
        if (front.windowId === undefined) return verifyPointClear();
        let known = this.windows.known(front.windowId);
        if (!known) {
          await this.windows.listWindows().catch(() => undefined);
          known = this.windows.known(front.windowId);
          const now = await this.hooks.frontmost();
          if (now?.pid !== pid || now.windowId !== front.windowId) return false;
        }
        return (
          known !== undefined && known.pid === pid && known.layer > 0 && (await verifyPointClear())
        );
      }
      await pause(20, run.signal);
    }
  }

  /** macOS (and native-monitored Windows) must not redirect the user's keyboard to another window of their current app. */
  async checkKeyboard({ pid, windowId }: AppWindow): Promise<void> {
    if (this.platform !== "darwin" && !(this.platform === "win32" && this.hasNativeFront)) return;
    const front = await this.hooks.frontmost();
    if (!front?.pid) throw new UserActiveError("cannot verify which app has the keyboard");
    if (front.pid === pid && front.windowId !== windowId) {
      throw new UserActiveError(
        "another window of this app is in front. Wait until the user switches apps",
      );
    }
  }

  /** What was meant for a window before it was closed is not for the one that may have its id now. */
  checkStillOpen(window: AppWindow): void {
    if (!this.windows.closings.isSince(window.closings, window)) return;
    const message = `Window ${window.windowId} may have been closed or minimized meanwhile. List the windows again.`;
    throw new Refused(fail("stale_observation", message));
  }

  /** The user wants the window: its app, which is kept behind theirs, may come to the front and stay there. */
  async bringForward(windowId: number): Promise<void> {
    const window = this.windows.itself(windowId);
    if (!window) return;
    const turn = new AbortController();
    const unwatch = this.windows.closings.watch(window, () => turn.abort());
    // Before the app may come: a listing can take long. One that fails says nothing against the window.
    await Promise.race([this.windows.listWindows().catch(() => undefined), pause(RAISE_MS)]);
    if (!turn.signal.aborted) {
      const hold = await this.hooks.letForward(false).catch(() => undefined);
      // If it does not come, it stays where it is, and the user can still click on it.
      const raised = this.putInFront(window, turn.signal).catch(() => undefined);
      await Promise.race([raised, pause(FORWARD_MS)]);
      turn.abort();
      await hold?.end().catch(() => undefined);
    }
    unwatch();
  }

  private async putInFront(window: AppWindow, signal: AbortSignal): Promise<void> {
    const raise = async () => {
      signal.throwIfAborted();
      await this.system("bring_to_front", windowArgs(window), { signal });
    };
    const restore = async () => {
      signal.throwIfAborted();
      await this.hooks.restore({ pid: window.pid, windowId: window.windowId, only: true });
    };
    // On Windows the driver can reset the system's last input time: only when the call that also gives the focus back fails.
    const raised = this.platform === "win32" ? restore().catch(raise) : raise();
    raised.catch(() => undefined);
    const isMac = this.platform === "darwin";
    if (!isMac) await raised;
    for (const until = this.now() + RAISE_MS; this.now() < until; await pause(20, signal))
      if ((await this.hooks.frontmost())?.pid === window.pid) break;
    // On a Mac the driver has the app in front at once, and the window a second later. Only it brings back a minimized one.
    if (isMac && this.windows.known(window.windowId)) await restore().catch(() => undefined);
    await raised;
  }
}
