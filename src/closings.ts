// Which windows have been closed, in the order in which they were. The system uses window ids again, and an app may keep a
// closed window and open it with something else in it: nothing that began before may be about the next one.

/** Of older ones only the number of the last is kept. */
const MOST = 512;

export class Closings {
  private readonly last = new Map<number, number>();
  /** Ends what is being sent to a window. */
  private readonly inputs = new Map<number, AbortController>();
  private forgotten = 0;
  /** How many there have been. */
  count = 0;

  add(windowId: number): void {
    this.inputs.get(windowId)?.abort();
    this.inputs.delete(windowId);
    this.last.delete(windowId);
    this.last.set(windowId, ++this.count);
    if (this.last.size <= MOST) return;
    const [oldest, at] = this.last.entries().next().value!;
    this.last.delete(oldest);
    this.forgotten = at;
  }

  /** Whether a window has been closed since there were `count` closings. */
  isSince(count: number, windowId: number): boolean {
    return (this.last.get(windowId) ?? this.forgotten) > count;
  }

  /** Aborts when the window is closed. */
  signal(windowId: number): AbortSignal {
    const input = this.inputs.get(windowId) ?? new AbortController();
    this.inputs.set(windowId, input);
    return input.signal;
  }
}
