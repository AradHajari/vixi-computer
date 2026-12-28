// Which windows have been closed, in the order in which they were. The system uses window ids again, and an app may keep a
// closed window and open it with something else in it: nothing that began before may be about the next one.

/** A window of one process. The same id in another process is another window. */
export interface Place {
  readonly windowId: number;
  readonly pid: number;
}

/** Of older ones only the number of the last is kept. */
const MOST = 512;

const keyOf = ({ windowId, pid }: Place) => `${pid}/${windowId}`;

export class Closings {
  private readonly last = new Map<string, number>();
  private readonly watchers = new Map<string, Set<() => void>>();
  private forgotten = 0;
  /** How many there have been. */
  count = 0;

  /** It may have been closed: it has left the list, or for a while nobody was there to see. */
  add(window: Place): void {
    const key = keyOf(window);
    this.last.delete(key);
    this.last.set(key, ++this.count);
    if (this.last.size <= MOST) return;
    const [oldest, at] = this.last.entries().next().value!;
    this.last.delete(oldest);
    this.forgotten = at;
  }

  /** It has been closed. */
  end(window: Place): void {
    this.add(window);
    for (const tell of this.watchers.get(keyOf(window)) ?? []) tell();
  }

  /** Whether a window has, or may have, been closed since there were `count` closings. */
  isSince(count: number, window: Place): boolean {
    return (this.last.get(keyOf(window)) ?? this.forgotten) > count;
  }

  /** Calls `tell` when the window is closed, until what this returns is called. */
  watch(window: Place, tell: () => void): () => void {
    const key = keyOf(window);
    const all = this.watchers.get(key) ?? new Set();
    this.watchers.set(key, all.add(tell));
    return () => {
      all.delete(tell);
      if (all.size === 0) this.watchers.delete(key);
    };
  }
}
