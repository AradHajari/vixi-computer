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

/** The window that has the user's keyboard. */
export interface Front {
  readonly pid?: number | undefined;
  readonly windowId?: number | undefined;
}

export interface ForegroundHooks {
  /** Milliseconds since the last user keyboard/mouse input. Unknown → 0 (fail closed). */
  idleMs(): Promise<number>;
  frontmost(): Promise<Front | undefined>;
  restore(front: Front): Promise<void>;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

/** Why a call was aborted, when the user pressed Take over: the window is theirs now, and stays in front. */
export const TAKEN_OVER = "taken over";

/**
 * Foreground bursts take the user's real pointer and focus, so they run one at a time, only after about 1.5 s without
 * input, and give the front back afterwards, unless the user has moved on to another window themselves or taken over.
 */
export class ForegroundGate {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly hooks: ForegroundHooks;
  private readonly idleRequiredMs: number;
  private readonly maxWaitMs: number;

  constructor(
    hooks: ForegroundHooks,
    options: { idleRequiredMs?: number; maxWaitMs?: number } = {},
  ) {
    this.hooks = hooks;
    this.idleRequiredMs = options.idleRequiredMs ?? 1500;
    this.maxWaitMs = options.maxWaitMs ?? 10_000;
  }

  /** With `stays` the target keeps the front, unless the burst fails. */
  run<T>(
    burst: () => Promise<T>,
    signal: AbortSignal,
    target: Front,
    { stays = false } = {},
  ): Promise<T> {
    const next = this.tail.then(() => this.runOne(burst, signal, target, stays));
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async runOne<T>(
    burst: () => Promise<T>,
    signal: AbortSignal,
    target: Front,
    stays: boolean,
  ): Promise<T> {
    for (let waited = 0; ;) {
      signal.throwIfAborted();
      const idle = await this.hooks.idleMs();
      if (idle >= this.idleRequiredMs) break;
      if (waited >= this.maxWaitMs) throw new UserActiveError();
      const pause = Math.max(50, this.idleRequiredMs - idle);
      await this.hooks.wait(pause, signal);
      waited += pause;
    }
    const front = await this.hooks.frontmost();
    // Asking took a moment: the user may have come back in it.
    if ((await this.hooks.idleMs()) < this.idleRequiredMs / 3) throw new UserActiveError();
    let keep = false;
    try {
      const result = await burst();
      keep = stays;
      return result;
    } finally {
      const now = await this.hooks.frontmost().catch(() => undefined);
      const moved = front && (front.pid !== now?.pid || front.windowId !== now?.windowId);
      const ours = now === undefined || now.pid === target.pid;
      if (!keep && moved && ours && signal.reason !== TAKEN_OVER) {
        await this.hooks.restore(front).catch(() => undefined);
      }
    }
  }
}
