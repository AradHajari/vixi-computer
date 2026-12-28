// Who has each window: Vixi (active, or idle after a quiet spell), or the user (after Take over or Stop). The rules and
// times are those of Vixi for Chrome's tabs, so that the same buttons mean the same thing in both.
import type { Place } from "./closings.ts";
import type { Overlay, OverlayState } from "./overlay.ts";
import type { ToolOutcome } from "./protocol.ts";

export const IDLE_MS = 15_000;
export const RELEASE_MS = 90_000;
export const STOP_MS = 120_000;
export const TAKEOVER_MS = 15 * 60_000;

const REFUSALS = {
  stopped: {
    status: "error",
    code: "user_stopped",
    message:
      "The user pressed Stop on this window. Stop working here and tell them; do not retry unless they ask you to continue.",
  },
  takeover: {
    status: "error",
    code: "user_took_over",
    message:
      "The user took over this window and is using it. Do not act on it; tell them you are waiting and that they can press 'Hand back to Vixi' when done, or ask them what to do next.",
  },
} as const satisfies Record<string, ToolOutcome>;

/** A tool call, told from others by being itself. */
interface Call {
  readonly caller: { readonly threadId: string };
  readonly startedAt: number;
}

interface Window extends Place {
  readonly name: string;
}

interface Hold extends Place {
  app: string;
  state: OverlayState;
  /** The agents using the window, with their calls running on it: it neither idles nor lets go while there are any. */
  readonly calls: Map<string, Set<Call>>;
  /** When the last call of each of them started, and when it ended or was last heard of. */
  readonly used: Map<string, { readonly from: number; readonly to: number }>;
  timer?: ReturnType<typeof setTimeout>;
}

export class WindowControl {
  private readonly holds = new Map<number, Hold>();
  /** Counts up when a window changes hands: the user takes it, or Vixi lets go of it. */
  turns = 0;
  private readonly overlay: Overlay;
  /**
   * It is the overlay that says when a window has been closed: up to now nobody may have heard of it, or from now on nobody
   * will, as no agent has the window any more (`isOver`).
   */
  private readonly onGap: (window: Place, isOver: boolean) => void;

  constructor(overlay: Overlay, onGap: WindowControl["onGap"] = () => undefined) {
    this.overlay = overlay;
    this.onGap = onGap;
  }

  /** Why no call may touch this window now, if so. */
  refusal(windowId: number): Extract<ToolOutcome, { status: "error" }> | undefined {
    const state = this.holds.get(windowId)?.state;
    return state === "stopped" || state === "takeover" ? REFUSALS[state] : undefined;
  }

  /** A call starts on the window: the outline and bar appear, or wake up. */
  enter({ windowId, pid, name: app }: Window, call: Call): void {
    if (this.holds.has(windowId) && this.holds.get(windowId)!.pid !== pid) this.release(windowId);
    const fresh: Hold = {
      windowId,
      pid,
      app,
      state: "idle",
      calls: new Map(),
      used: new Map(),
    };
    const hold = this.holds.get(windowId) ?? fresh;
    // The window used last is the last one.
    this.holds.delete(windowId);
    this.holds.set(windowId, hold);
    hold.app = app;
    const { threadId } = call.caller;
    hold.calls.set(threadId, (hold.calls.get(threadId) ?? new Set()).add(call));
    this.use(hold, call);
    clearTimeout(hold.timer);
    if (hold.state !== "active") this.become(hold, "active");
  }

  leave(windowId: number, call: Call): void {
    const hold = this.holds.get(windowId);
    // The agent may have let go of the window while its call was ending.
    if (!hold?.calls.get(call.caller.threadId)?.delete(call)) return;
    this.use(hold, call);
    this.schedule(hold);
  }

  private use({ used }: Hold, { caller: { threadId }, startedAt }: Call): void {
    const from = Math.max(startedAt, used.get(threadId)?.from ?? 0);
    used.set(threadId, { from, to: Date.now() });
  }

  /** The user pressed Stop or Take over. */
  take(windowId: number, state: "stopped" | "takeover"): void {
    const hold = this.holds.get(windowId);
    if (!hold) return;
    this.turns++;
    this.become(hold, state);
    this.schedule(hold);
  }

  handBack(windowId: number): void {
    const hold = this.holds.get(windowId);
    if (!hold) return;
    this.become(hold, "active");
    this.schedule(hold);
  }

  release(windowId: number): void {
    const hold = this.holds.get(windowId);
    if (!hold) return;
    this.turns++;
    clearTimeout(hold.timer);
    this.holds.delete(windowId);
    this.overlay.remove(windowId);
    this.onGap(hold, true);
  }

  /**
   * Lets go of everything an agent held, or all agents, except windows another one is still using, and those the user holds:
   * Stop has to outlast the call it ended.
   */
  releaseThread(threadId?: string): void {
    for (const hold of this.holds.values()) {
      if (threadId === undefined) this.release(hold.windowId);
      else if (hold.calls.delete(threadId) && !this.refusal(hold.windowId)) {
        if (hold.calls.size === 0) this.release(hold.windowId);
        else this.schedule(hold);
      }
    }
  }

  /** The windows an agent has used, the latest last. */
  windowsOf(threadId: string): number[] {
    return [...this.holds.values()].filter((h) => h.calls.has(threadId)).map((h) => h.windowId);
  }

  /**
   * The same, with when its last call there started. Not one that it has long left, and that is held for another agent: what
   * that one does there is none of its business.
   */
  usedBy(threadId: string): { windowId: number; pid: number; at: number }[] {
    return this.windowsOf(threadId).flatMap((windowId) => {
      const { pid, calls, used } = this.holds.get(windowId)!;
      const { from, to } = used.get(threadId)!;
      const isOver = calls.get(threadId)!.size === 0 && Date.now() - to > RELEASE_MS;
      return isOver ? [] : [{ windowId, pid, at: from }];
    });
  }

  /** The process whose window is held under this id. */
  pidOf(windowId: number): number | undefined {
    return this.holds.get(windowId)?.pid;
  }

  /** The overlay process died, and the next one knows nothing. */
  redraw(): void {
    for (const hold of this.holds.values()) {
      this.overlay.set(hold.windowId, hold.state, hold.app);
      this.onGap(hold, false);
    }
  }

  private become(hold: Hold, state: OverlayState): void {
    hold.state = state;
    this.overlay.set(hold.windowId, state, hold.app);
  }

  private schedule(hold: Hold): void {
    clearTimeout(hold.timer);
    if (hold.state === "active") {
      if ([...hold.calls.values()].some((calls) => calls.size > 0)) return;
      hold.timer = setTimeout(() => {
        this.become(hold, "idle");
        this.schedule(hold);
      }, IDLE_MS);
    } else {
      const quiet = {
        idle: RELEASE_MS - IDLE_MS,
        stopped: STOP_MS,
        takeover: TAKEOVER_MS,
      }[hold.state];
      hold.timer = setTimeout(() => this.release(hold.windowId), quiet);
    }
    hold.timer.unref?.();
  }
}
