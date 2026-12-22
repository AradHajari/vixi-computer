// Write leases (one thread per window at a time) and the per-desktop foreground mutex.
export type Clock = () => number;

export interface Lease {
  readonly key: string;
  readonly threadId: string;
  expiresAt: number;
}

export function leaseKey(appId: string, windowId: number | undefined): string {
  return `${appId}#${windowId ?? "*"}`;
}

export class LeaseTable {
  private readonly leases = new Map<string, Lease>();
  private readonly now: Clock;
  private readonly ttlMs: number;

  constructor(options: { readonly now?: Clock; readonly ttlMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? 60_000;
  }

  /** Acquire or renew. Returns the other holder's threadId when busy. */
  acquire(key: string, threadId: string): { ok: true } | { ok: false; holder: string } {
    const now = this.now();
    const current = this.leases.get(key);
    if (current && current.threadId !== threadId && current.expiresAt > now) {
      return { ok: false, holder: current.threadId };
    }
    this.leases.set(key, { key, threadId, expiresAt: now + this.ttlMs });
    return { ok: true };
  }

  release(threadId?: string, key?: string): number {
    let count = 0;
    for (const lease of this.leases.values()) {
      if (
        (threadId === undefined || lease.threadId === threadId) &&
        (key === undefined || lease.key === key)
      ) {
        this.leases.delete(lease.key);
        count++;
      }
    }
    return count;
  }

  heldBy(threadId: string): ReadonlyArray<string> {
    const now = this.now();
    return [...this.leases.values()]
      .filter((l) => l.threadId === threadId && l.expiresAt > now)
      .map((l) => l.key);
  }
}

export class UserActiveError extends Error {
  constructor() {
    super("the user is using the computer; try again when they stop");
  }
}

export interface ForegroundHooks {
  /** Milliseconds since the last user keyboard/mouse input. Unknown → 0 (fail closed). */
  idleMs(): Promise<number>;
  frontmost(): Promise<string | undefined>;
  restore(appId: string): Promise<void>;
  wait(ms: number): Promise<void>;
}

/**
 * Foreground bursts take the user's real pointer and focus, so they run one at a time per desktop,
 * only after ~1.5s of user idle, restore the user's frontmost app afterwards (only if the user did
 * not switch away to another window themselves), and stop (`user_active`) on activity or stop.
 */
export class ForegroundGate {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly hooks: ForegroundHooks;
  private readonly idleRequiredMs: number;
  private readonly maxWaitMs: number;
  private abortedAll = 0;
  private readonly abortedThreads = new Map<string, number>();

  constructor(
    hooks: ForegroundHooks,
    options: { idleRequiredMs?: number; maxWaitMs?: number } = {},
  ) {
    this.hooks = hooks;
    this.idleRequiredMs = options.idleRequiredMs ?? 1500;
    this.maxWaitMs = options.maxWaitMs ?? 10_000;
  }

  /** Ends every queued or running burst at its next check. */
  abortAll(): void {
    this.abortedAll++;
  }

  /** Ends queued or running bursts belonging to one thread. */
  abortThread(threadId: string): void {
    this.abortedThreads.set(threadId, (this.abortedThreads.get(threadId) ?? 0) + 1);
  }

  run<T>(
    burst: (check: () => Promise<void>) => Promise<T>,
    threadId?: string,
    targetPid?: number,
  ): Promise<T> {
    const globalGen = this.abortedAll;
    const threadGen = threadId !== undefined ? (this.abortedThreads.get(threadId) ?? 0) : 0;
    const next = this.tail.then(() =>
      this.runOne(burst, globalGen, threadId, threadGen, targetPid),
    );
    this.tail = next.catch(() => undefined);
    return next;
  }

  private isAborted(globalGen: number, threadId: string | undefined, threadGen: number): boolean {
    if (this.abortedAll !== globalGen) return true;
    if (threadId !== undefined && (this.abortedThreads.get(threadId) ?? 0) !== threadGen) {
      return true;
    }
    return false;
  }

  private async runOne<T>(
    burst: (check: () => Promise<void>) => Promise<T>,
    globalGen: number,
    threadId: string | undefined,
    threadGen: number,
    targetPid: number | undefined,
  ): Promise<T> {
    let waited = 0;
    for (;;) {
      if (this.isAborted(globalGen, threadId, threadGen)) throw new UserActiveError();
      const idle = await this.hooks.idleMs();
      if (idle >= this.idleRequiredMs) break;
      if (waited >= this.maxWaitMs) throw new UserActiveError();
      const step = Math.max(50, this.idleRequiredMs - idle);
      await this.hooks.wait(step);
      waited += step;
    }
    const front = await this.hooks.frontmost();
    const check = async () => {
      if (this.isAborted(globalGen, threadId, threadGen)) throw new UserActiveError();
      if ((await this.hooks.idleMs()) < this.idleRequiredMs / 3) throw new UserActiveError();
    };
    let ran = false;
    try {
      ran = true;
      return await burst(check);
    } finally {
      if (ran && front) {
        const after = await this.hooks.frontmost().catch(() => undefined);
        // Restore only when the target app (or unknown) is in front, never overriding a window the user switched to.
        const targetId = targetPid !== undefined ? String(targetPid) : undefined;
        if (!after || after === front || (targetId !== undefined && after === targetId)) {
          if (after !== front) await this.hooks.restore(front).catch(() => undefined);
        }
      }
    }
  }
}
