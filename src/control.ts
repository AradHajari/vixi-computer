// Who has each window: Vixi (active, or idle after a quiet spell), or the user (after Take over or Stop). The rules and
// times are those of Vixi for Chrome's tabs, so that the same buttons mean the same thing in both.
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

interface Hold {
  readonly windowId: number;
  threadId: string;
  app: string;
  state: OverlayState;
  /** Calls running on the window: it neither idles nor lets go while there are any. */
  calls: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class WindowControl {
  private readonly holds = new Map<number, Hold>();
  private readonly overlay: Overlay;

  constructor(overlay: Overlay) {
    this.overlay = overlay;
  }

  /** Why no call may touch this window now, if so. */
  refusal(windowId: number): ToolOutcome | undefined {
    const state = this.holds.get(windowId)?.state;
    return state === "stopped" || state === "takeover" ? REFUSALS[state] : undefined;
  }

  /** A call starts on the window: the outline and bar appear, or wake up. */
  enter(windowId: number, app: string, threadId: string): void {
    const hold = this.holds.get(windowId) ?? {
      windowId,
      threadId,
      app,
      state: "idle",
      calls: 0,
    };
    this.holds.set(windowId, hold);
    hold.threadId = threadId;
    hold.app = app;
    hold.calls++;
    clearTimeout(hold.timer);
    if (hold.state !== "active") this.become(hold, "active");
  }

  leave(windowId: number): void {
    const hold = this.holds.get(windowId);
    if (!hold) return;
    hold.calls--;
    this.schedule(hold);
  }

  /** The user pressed Stop or Take over. Returns whose work that ends. */
  take(windowId: number, state: "stopped" | "takeover"): string | undefined {
    const hold = this.holds.get(windowId);
    if (!hold) return undefined;
    this.become(hold, state);
    this.schedule(hold);
    return hold.threadId;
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
    clearTimeout(hold.timer);
    this.holds.delete(windowId);
    this.overlay.remove(windowId);
  }

  /** Lets go of everything a thread held, except what the user holds: Stop has to outlast the call it ended. */
  releaseThread(threadId?: string): void {
    for (const hold of this.holds.values()) {
      if (threadId !== undefined && hold.threadId !== threadId) continue;
      if (threadId === undefined || !this.refusal(hold.windowId)) this.release(hold.windowId);
    }
  }

  windowsOf(threadId: string): number[] {
    return [...this.holds.values()].filter((h) => h.threadId === threadId).map((h) => h.windowId);
  }

  /** The overlay process died, and the next one knows nothing. */
  redraw(): void {
    for (const hold of this.holds.values()) this.overlay.set(hold.windowId, hold.state, hold.app);
  }

  private become(hold: Hold, state: OverlayState): void {
    hold.state = state;
    this.overlay.set(hold.windowId, state, hold.app);
  }

  private schedule(hold: Hold): void {
    clearTimeout(hold.timer);
    if (hold.state === "active") {
      if (hold.calls > 0) return;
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
