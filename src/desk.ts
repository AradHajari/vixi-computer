// What every tool works with: the driver, the windows and who may use them, and the cursor the user sees in them.
import type { ConsentStore } from "./consent.ts";
import { WindowControl } from "./control.ts";
import { DriverTransportError, type DriverResult, type Drivers } from "./driver/mcpStdio.ts";
import {
  ForegroundGate,
  LeaseTable,
  leaseKey,
  type ForegroundHooks,
  type Front,
} from "./leases.ts";
import { noOverlay, type CursorMessage, type Overlay } from "./overlay.ts";
import type { Focus, Pen } from "./pen.ts";
import { Pointer } from "./pointer.ts";
import { isBlockedApp, isProtectedApp } from "./policy.ts";
import { macIdleMs, pause } from "./presence.ts";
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
/** Nobody at the keyboard for this long: a window the user has to act on may come to the front by itself. */
export const AWAY_MS = 3000;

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

/** One tool call. Stop, Take over or the client going away aborts it, wherever it is. */
export interface Run {
  readonly caller: CallerContext;
  readonly signal: AbortSignal;
  readonly abort: (reason?: unknown) => void;
  /** The windows it uses, until it ends. */
  readonly held: Set<number>;
  /** It already has the foreground gate. */
  gated?: boolean;
}

export interface DeskOptions {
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
}

export class Desk {
  readonly drivers: Drivers;
  readonly consent: ConsentStore;
  readonly overlay: Overlay;
  readonly pen: Pen | undefined;
  readonly focus: NonNullable<DeskOptions["focus"]>;
  readonly platform: HealthReport["platform"];
  readonly words: Words;
  readonly now: () => number;
  readonly leases: LeaseTable;
  readonly control: WindowControl;
  readonly pointer: Pointer;
  readonly windows: WindowDirectory;
  readonly hooks: ForegroundHooks;
  readonly memories = new Map<string, WindowMemory>();
  private readonly gate: ForegroundGate;
  /** Remote viewers of the windows: they get a new picture sooner when something happens. */
  private readonly live: Pick<StreamHub, "isWatching" | "bump">;

  constructor(options: DeskOptions, live: Pick<StreamHub, "isWatching" | "bump">) {
    this.live = live;
    this.drivers = options.drivers;
    this.consent = options.consent;
    this.overlay = options.overlay ?? noOverlay;
    this.pen = options.pen;
    this.focus = options.focus ?? (async () => ({}));
    this.platform = options.platform ?? (process.platform as HealthReport["platform"]);
    this.words = options.words ?? ENGLISH;
    this.now = options.now ?? Date.now;
    this.leases = new LeaseTable({ now: this.now });
    this.control = new WindowControl(this.overlay);
    this.pointer = new Pointer(this.overlay, (windowId) => live.isWatching(windowId), this.words);
    this.windows = new WindowDirectory((tool) => this.system(tool, {}));
    this.hooks = {
      idleMs: macIdleMs,
      wait: pause,
      frontmost: async () => {
        await this.windows.list();
        return this.windows.front;
      },
      restore: async (front) => void (await this.system("bring_to_front", windowArgs(front))),
      ...options.foreground,
    };
    this.gate = new ForegroundGate(this.hooks);
  }

  // Driver

  async drive(run: Run, tool: string, args: Args): Promise<DriverResult> {
    const { threadId } = run.caller;
    const driver = await this.drivers.get(threadId);
    const session = threadId.slice(0, 64);
    const result = await driver.call(tool, { ...args, session }, { signal: run.signal });
    if (run.signal.aborted) throw new DriverTransportError("aborted", "stopped");
    return result;
  }

  /** A call of Vixi's own, for no agent in particular. */
  async system(tool: string, args: Args): Promise<DriverResult> {
    return (await this.drivers.get(SYSTEM)).call(tool, { ...args, session: SYSTEM });
  }

  // Windows and permission

  memory({ caller: { threadId } }: Run): WindowMemory {
    const memory = this.memories.get(threadId) ?? new WindowMemory();
    this.memories.set(threadId, memory);
    return memory;
  }

  /** The window a call names, or its app's main window. */
  async window(args: Args): Promise<AppWindow> {
    const target = await this.windows.resolve(args);
    const window = target.windowId === undefined ? undefined : this.windows.known(target.windowId);
    if (window) return window;
    throw new Refused({
      status: "not_found",
      message: `${target.name} has no window: computer_app launch opens one`,
    });
  }

  /** Asks the user where that is needed, and throws the question. */
  ask(run: Run, target: Target, operation: string, reason: ConsentReason): void {
    const { threadId, autoApprove } = run.caller;
    const asked = this.consent.check({
      threadId,
      appId: target.appId,
      appName: target.name,
      ...(target.windowId === undefined ? {} : { windowId: target.windowId }),
      operation,
      reason,
      ...(autoApprove === undefined ? {} : { autoApprove }),
    });
    if (asked) throw new Refused(asked);
  }

  /** Whether an agent may touch the app, and for writes whether nobody else is writing to the window. */
  permit(run: Run, target: Target, operation: string, write: boolean): void {
    if (isBlockedApp(target)) throw new Refused(blocked(target.name));
    this.ask(run, target, operation, isProtectedApp(target) ? "protected_app" : "control_app");
    if (!write) return;
    const key = leaseKey(target.appId, target.windowId);
    if (!this.leases.acquire(key, run.caller.threadId).ok) {
      throw new Refused(
        fail("lease_busy", "another agent is using this window: pick another one, or try later"),
      );
    }
  }

  /** Takes a window for a call: Vixi's outline and controls are on it until the call ends. Not if the user holds it. */
  take(run: Run, window: AppWindow, operation: string, write: boolean): void {
    this.permit(run, window, operation, write);
    const refusal = this.control.refusal(window.windowId);
    if (refusal) throw new Refused(refusal);
    if (run.held.has(window.windowId)) return;
    run.held.add(window.windowId);
    this.control.enter(window.windowId, window.name, run.caller.threadId);
  }

  release(run: Run): void {
    for (const windowId of run.held) this.control.leave(windowId, run.caller.threadId);
  }

  audit(run: Run, target: Target, entry: { type: string } & Args): void {
    const { appId, windowId } = target;
    this.consent.audit({ threadId: run.caller.threadId, appId, windowId, ...entry });
  }

  // The user's side of the screen

  /** Shows a step and waits for its cursor to arrive. Returns whether anyone could see it. */
  show(run: Run, { windowId }: AppWindow, message: CursorMessage): Promise<boolean> {
    const seen = this.pointer.aim(windowId, message, (ms) => pause(ms, run.signal));
    this.live.bump(windowId);
    return seen;
  }

  /** Something has happened in a window. */
  bump(windowId: number): void {
    this.live.bump(windowId);
  }

  /** Runs something that needs the front, in a pause of the user's. With `stays` the front is not given back. */
  inForeground<T>(
    run: Run,
    target: Front,
    burst: () => Promise<T>,
    options: { stays?: boolean } = {},
  ): Promise<T> {
    if (run.gated) return burst();
    const gated = async () => {
      run.gated = true;
      try {
        return await burst();
      } finally {
        run.gated = false;
      }
    };
    return this.gate.run(gated, run.signal, target, options);
  }

  /**
   * Input to another window of the very app the user is typing in would move their keys there too: macOS has one key window
   * per app. So that waits for a pause and gives the window back, like anything else that takes the foreground.
   */
  async besideUser<T>(
    run: Run,
    windows: ReadonlyArray<AppWindow>,
    work: () => Promise<T>,
  ): Promise<T> {
    const { front } = this.windows;
    const beside = windows.find((w) => front?.pid === w.pid && front.windowId !== w.windowId);
    const here = beside && (await this.hooks.idleMs()) < AWAY_MS;
    return here ? this.inForeground(run, beside, work) : work();
  }

  bringForward(windowId: number): void {
    const window = this.windows.known(windowId);
    if (window) void this.system("bring_to_front", windowArgs(window)).catch(() => undefined);
  }
}
