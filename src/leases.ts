// Write leases (one thread per window at a time) and the per-desktop foreground mutex.
export type Clock = () => number;

/** How long an agent keeps what it works in after its last step: it needs time to think of the next one. */
export const HOLD_MS = 60_000;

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
    this.ttlMs = options.ttlMs ?? HOLD_MS;
  }

  /** Whether a thread could have it: nobody else does. */
  isFree(key: string, threadId: string): boolean {
    const current = this.leases.get(key);
    return !current || current.threadId === threadId || current.expiresAt <= this.now();
  }

  /** Acquire or renew. */
  acquire(key: string, threadId: string): boolean {
    if (!this.isFree(key, threadId)) return false;
    const now = this.now();
    for (const lease of this.leases.values()) {
      if (lease.expiresAt <= now) this.leases.delete(lease.key);
    }
    this.leases.set(key, { key, threadId, expiresAt: now + this.ttlMs });
    return true;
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
  constructor(advice = "try again when they stop") {
    super(`the user is using the computer; ${advice}`);
  }
}

/** The window that has the user's keyboard. */
export interface Front {
  readonly pid?: number | undefined;
  readonly windowId?: number | undefined;
  /** No other window of its app will do. Without this, one that is gone, such as a bubble, stands for its app. */
  readonly only?: boolean;
}

export interface ForegroundHooks {
  /** Milliseconds since the last user keyboard/mouse input. Unknown → 0 (fail closed). */
  idleMs(): Promise<number>;
  frontmost(): Promise<Front | undefined>;
  restore(front: Front): Promise<void>;
  /** Lets an agent's window have the front, and holds the user's keys back if need be, until that ends. */
  letForward(holdsKeys: boolean): Promise<{ end(): Promise<void> } | undefined>;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

/** The front, from when it is taken until it is given back. */
interface Turn {
  end(options?: { keepsFront: boolean }): Promise<void>;
}

/** Why a call was aborted, when the user pressed Take over: the window is theirs now, and stays in front. */
export const TAKEN_OVER = "taken over";

/**
 * Foreground bursts take the user's real pointer and focus, so they run one at a time, only after about 1.5 s without
 * input, and give the front back afterwards, unless the user has moved on to another window themselves or taken over.
 */
export class ForegroundGate {
  private locked = false;
  private readonly waiters: Array<{ grant: () => void; cancelled: boolean }> = [];
  private readonly hooks: ForegroundHooks;
  private readonly idleRequiredMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  /** When a burst last did something: its clicks and keys are input like the user's. */
  private busyUntil = 0;

  constructor(
    hooks: ForegroundHooks,
    options: { idleRequiredMs?: number; maxWaitMs?: number; now?: () => number } = {},
  ) {
    this.hooks = hooks;
    this.idleRequiredMs = options.idleRequiredMs ?? 1500;
    this.maxWaitMs = options.maxWaitMs ?? 20_000;
    this.now = options.now ?? Date.now;
  }

  /** Runs a burst that puts these apps in front. With `stays` they keep it, unless the burst fails. */
  async run<T>(
    burst: () => Promise<T>,
    signal: AbortSignal,
    pids: ReadonlyArray<number>,
    { stays = false } = {},
  ): Promise<T> {
    const turn = await this.take(signal, pids, { stays });
    let keepsFront = false;
    try {
      const result = await this.busy(burst);
      keepsFront = stays;
      return result;
    } finally {
      await turn.end({ keepsFront });
    }
  }

  private acquireSlot(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        cancelled: false,
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        waiter.cancelled = true;
        reject(signal.reason ?? new Error("stopped"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private releaseSlot(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (!next.cancelled) {
        next.grant();
        return;
      }
    }
    this.locked = false;
  }

  /** Takes the front in a pause of the user's. Nobody else gets it until the turn ends. */
  async take(
    signal: AbortSignal,
    apps: ReadonlyArray<number>,
    { stays = false } = {},
  ): Promise<Turn> {
    await this.acquireSlot(signal);
    let released = false;
    const free = () => {
      if (released) return;
      released = true;
      this.releaseSlot();
    };
    try {
      // Where the front stays, the user goes on typing in the new window.
      const { front, hold } = await this.inPause(signal, !stays);
      const pids = new Set(apps);
      const end = async ({ keepsFront } = { keepsFront: false }) => {
        try {
          if (!keepsFront && signal.reason !== TAKEN_OVER) await this.giveBack(front, pids);
        } finally {
          try {
            await hold?.end();
          } finally {
            free();
          }
        }
      };
      return { end };
    } catch (error) {
      free();
      throw error;
    }
  }

  /** A burst of input in front. */
  private async busy<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } finally {
      this.busyUntil = this.now();
    }
  }

  /** Whether the user is doing something just now. */
  private async isWanted(): Promise<boolean> {
    return (await this.idleMs()) < this.idleRequiredMs / 3;
  }

  /** The window the user is in, and leave to have the front, once they pause. */
  private async inPause(signal: AbortSignal, holdsKeys: boolean) {
    const deadline = this.now() + this.maxWaitMs;
    let left = this.maxWaitMs;
    for (;;) {
      signal.throwIfAborted();
      const idle = await this.idleMs();
      if (idle >= this.idleRequiredMs) {
        const front = await this.hooks.frontmost();
        const hold = await this.hooks.letForward(holdsKeys);
        // The user may have come back before their keys were held back. One that is on its way still would get into the middle
        // of what the agent types, if that is in the same app.
        if (!(await this.isWanted())) return { front, hold };
        await hold?.end();
        if (this.now() >= deadline || left <= 0) throw new UserActiveError();
        await this.hooks.wait(50, signal);
        left -= 50;
        continue;
      }
      if (left <= 0 || this.now() >= deadline) throw new UserActiveError();
      const pause = Math.max(50, this.idleRequiredMs - idle);
      await this.hooks.wait(pause, signal);
      left -= pause;
    }
  }

  private async giveBack(front: Front | undefined, pids: ReadonlySet<number>): Promise<void> {
    const now = await this.hooks.frontmost().catch(() => undefined);
    // The driver may have made the user's app active again and left its window behind the agent's.
    const isBack = front?.pid === now?.pid && front?.windowId === now?.windowId;
    const isOurs = now?.pid === undefined || pids.has(now.pid);
    if (front && (isBack || isOurs)) await this.hooks.restore(front).catch(() => undefined);
  }

  private async idleMs(): Promise<number> {
    // From before the answer: the time it takes would make the last input look later than it was, and not from here.
    const asked = this.now();
    const idle = await this.hooks.idleMs();
    return idle > 0 && asked - idle <= this.busyUntil ? Infinity : idle;
  }
}
