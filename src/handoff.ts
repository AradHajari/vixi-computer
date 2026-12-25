// computer_handoff: the user does their part in a window and presses Continue on it.
import { fail, num, windowArgs, type Args, type Desk, type Run } from "./desk.ts";
import { UserActiveError } from "./leases.ts";
import { orStopped } from "./presence.ts";
import type { ToolOutcome } from "./protocol.ts";

const HANDOFF_MS = 300_000;
/** Nobody at the keyboard for this long: the window the user has to act on may come to the front by itself. */
const AWAY_MS = 3000;

type End = "continued" | "window_closed" | "timed_out";

export class Handoffs {
  private readonly desk: Desk;
  private readonly waiting = new Map<number, (end: End) => void>();

  constructor(desk: Desk) {
    this.desk = desk;
  }

  waitingFor(windowId: number): boolean {
    return this.waiting.has(windowId);
  }

  /** The user pressed Continue, or closed the window. */
  end(windowId: number, end: End): void {
    this.waiting.get(windowId)?.(end);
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
    desk.audit(run, window, { type: "handoff", message });
    // Reserve the slot immediately before any awaits so concurrent handoffs on the same window cannot race.
    let resolveEnd: ((end: End) => void) | undefined;
    const ended = new Promise<End>((resolve) => {
      resolveEnd = resolve;
    });
    this.waiting.set(windowId, (end) => resolveEnd?.(end));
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
      // The user has to see the window to do their part, but not in the middle of a sentence elsewhere.
      if ((await desk.hooks.idleMs()) > AWAY_MS) {
        const bring = () => desk.drive(run, "bring_to_front", windowArgs(window));
        await desk.inForeground(run, window, bring, { stays: true }).catch((error: unknown) => {
          if (!(error instanceof UserActiveError)) throw error;
        });
      }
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
