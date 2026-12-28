// Moves the AI cursor for the engine and holds a step back until the cursor has arrived, so that what the user sees and
// what happens to the window are one motion. Decoration only: it never fails a call.
import type { CursorMessage, Overlay } from "./overlay.ts";
import { ENGLISH, type Words } from "./words.ts";

/** The longest a step waits for the cursor: a glide is 260-450 ms. */
const MAX_WAIT_MS = 800;
const REPEAT_MS = 1500;
const STILL_AFTER_MS = 4000;
/** What a step does is said this long: about a glide, and long enough to read. A status is shown again before that. */
const SAID_MS = 2000;

export type Wait = (ms: number) => Promise<void>;

export class Pointer {
  private readonly overlay: Overlay;
  /** Whether a remote viewer watches the window, which counts as visible too. */
  private readonly watched: (windowId: number) => boolean;
  private readonly words: Words;
  private readonly last = new Map<number, CursorMessage & { seq: number; shownAt: number }>();
  private seq = 0;

  constructor(overlay: Overlay, watched: (windowId: number) => boolean, words: Words = ENGLISH) {
    this.overlay = overlay;
    this.watched = watched;
    this.words = words;
  }

  /** Shows a step and waits until its cursor has arrived. Returns whether anyone could see it. */
  async aim(windowId: number, message: CursorMessage, wait: Wait): Promise<boolean> {
    this.remember(windowId, message);
    const { ms, visible } = await this.overlay.cursor(windowId, message);
    const seen = visible || this.watched(windowId);
    if (seen && ms > 0) await wait(Math.min(ms, MAX_WAIT_MS));
    return seen;
  }

  follow(windowId: number, message: CursorMessage): void {
    this.remember(windowId, message);
    this.overlay.follow(windowId, message);
  }

  /** A status at rest in the corner for as long as a read runs. Returns what ends it. */
  look(windowId: number, label: string): () => void {
    const message: CursorMessage = { action: "move", label };
    const show = () => this.follow(windowId, message);
    show();
    const timer = setInterval(show, REPEAT_MS);
    return () => clearInterval(timer);
  }

  /** "Still working…" once an action has run for a while. Returns what ends it. */
  stillWorking(windowId: number): () => void {
    let stop: (() => void) | undefined;
    const timer = setTimeout(() => {
      stop = this.look(windowId, this.words.stillWorking);
    }, STILL_AFTER_MS);
    return () => {
      clearTimeout(timer);
      stop?.();
    };
  }

  /** The last thing shown, for remote viewers of the window. */
  shown(windowId: number): (CursorMessage & { seq: number }) | undefined {
    return this.last.get(windowId);
  }

  /** What the agent is doing in the window, or has just done, as the window itself says. */
  doing(windowId: number): string | undefined {
    const { label, shownAt = -Infinity } = this.last.get(windowId) ?? {};
    return performance.now() - shownAt < SAID_MS ? label : undefined;
  }

  /** Forgets every window but some. */
  keep(isOpen: (windowId: number) => boolean): void {
    for (const windowId of this.last.keys()) if (!isOpen(windowId)) this.last.delete(windowId);
  }

  private remember(windowId: number, message: CursorMessage): void {
    this.last.set(windowId, { ...message, seq: ++this.seq, shownAt: performance.now() });
  }
}
