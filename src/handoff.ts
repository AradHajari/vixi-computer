// computer_handoff: the user does their part in a window and presses Continue on it.
import { fail, num, type Args, type Desk, type Run } from "./desk.ts";
import { orStopped } from "./presence.ts";
import type { ToolOutcome } from "./protocol.ts";

const HANDOFF_MS = 300_000;

type End = "continued" | "window_closed" | "timed_out";

export class Handoffs {
  private readonly desk: Desk;
  private readonly waiting = new Map<
    number,
    { readonly message: string; readonly end: (end: End) => void }
  >();
  /** Counts up when a window becomes the user's to do something in. */
  turns = 0;

  constructor(desk: Desk) {
    this.desk = desk;
    desk.onEnd.add((windowId, isClosed) => void (isClosed && this.end(windowId, "window_closed")));
  }

  waitingFor(windowId: number): boolean {
    return this.waiting.has(windowId);
  }

  /** The user pressed Continue, or the window has been closed. */
  end(windowId: number, end: End): void {
    this.waiting.get(windowId)?.end(end);
  }

  /** Tells an overlay that has started again about the banners. */
  redraw(): void {
    for (const [windowId, { message }] of this.waiting)
      this.desk.overlay.handoff(windowId, message);
  }

  async wait(run: Run, args: Args): Promise<ToolOutcome> {
    const { desk } = this;
    const message = args.message as string;
    const last = desk.control.windowsOf(run.caller.threadId).at(-1);
    const isNamed = args.app !== undefined || args.window_id !== undefined;
    if (!isNamed && last === undefined) return { status: "handoff", message };
    const window = await desk.window(isNamed ? args : { window_id: last });
    const { windowId } = window;
    if (this.waiting.has(windowId)) {
      return fail("invalid", "a handoff is already waiting for the user on this window");
    }
    desk.take(run, [window], "handoff", true);
    desk.audit(run, window, { type: "handoff" });
    // Reserve the slot immediately before any awaits so concurrent handoffs on the same window cannot race.
    let resolveEnd: ((end: End) => void) | undefined;
    const ended = new Promise<End>((resolve) => {
      resolveEnd = resolve;
    });
    this.waiting.set(windowId, { message, end: (end) => resolveEnd?.(end) });
    this.turns++;
    desk.pointer.hush(windowId);
    // Renew the write lease periodically for the duration of the handoff (which can outlast HOLD_MS = 60s).
    const renew = setInterval(() => {
      if (run.signal.aborted) return;
      try {
        desk.take(run, [window], "handoff", true);
      } catch {
        // Lease revoked, app blocked, or consent withdrawn: terminate handoff cleanly instead of crashing the daemon.
        this.end(windowId, "window_closed");
      }
    }, 30_000);
    renew.unref();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Only the user can tell a pause in typing from a decision to switch windows.
      // Without a banner to press Continue on, the agent has to ask the user itself.
      if (!desk.overlay.handoff(windowId, message)) return { status: "handoff", message };
      timer = setTimeout(() => this.end(windowId, "timed_out"), num(args.timeout_ms) ?? HANDOFF_MS);
      const end = await orStopped(ended, run.signal);
      return {
        status: "ok",
        result: end === "continued" ? { continued: true } : { continued: false, [end]: true },
      };
    } finally {
      clearInterval(renew);
      clearTimeout(timer);
      this.waiting.delete(windowId);
      desk.overlay.handoff(windowId);
    }
  }
}
