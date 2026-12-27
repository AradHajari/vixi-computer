// Keeps the apps agents work in behind the user's: one that opens a window may put itself in front, and what the user types
// would go on there. The native app does it (native/app/FrontGuard.swift), for as long as it is asked to.
import { HOLD_MS, type Front } from "./leases.ts";

export interface GuardedApp {
  readonly appId: string;
  readonly pid?: number | undefined;
}

export interface Hold {
  /** Whether it has ended by itself, as when the native app was started again. */
  readonly isOver: boolean;
  end(): Promise<void>;
}

export interface KeepBackEvents {
  readonly onChosen?: (front: Front) => void;
  readonly onLeft?: (pid: number) => void;
}

/** What the native app does for as long as it is held to it. Each resolves once it does. */
export interface Holds {
  keepBack(app: GuardedApp, events?: KeepBackEvents): Promise<Hold>;
  /** Lets any app have the front. With `holdsKeys` what the user types meanwhile goes to their own window afterwards. */
  letForward(holdsKeys: boolean): Promise<Hold>;
}

interface Kept {
  readonly app: GuardedApp;
  uses: number;
  hold?: Promise<Hold> | undefined;
  timer?: ReturnType<typeof setTimeout>;
}

export class FrontGuard {
  private readonly kept = new Map<string, Kept>();
  private readonly holds: Holds;
  private readonly events: KeepBackEvents | undefined;

  constructor(holds: Holds, events?: KeepBackEvents) {
    this.holds = holds;
    this.events = events;
  }

  /** Resolves once the app is kept back, to what lets go of it a while later. */
  async keep(app: GuardedApp): Promise<() => void> {
    const key = `${app.appId} ${app.pid ?? ""}`;
    const kept: Kept = this.kept.get(key) ?? { app, uses: 0 };
    this.kept.set(key, kept);
    clearTimeout(kept.timer);
    kept.uses += 1;
    try {
      await this.start(kept);
    } catch (error) {
      kept.uses -= 1;
      if (kept.uses <= 0) this.kept.delete(key);
      throw error;
    }
    return () => {
      kept.uses -= 1;
      if (kept.uses > 0) return;
      kept.timer = setTimeout(() => {
        this.kept.delete(key);
        void this.stop(kept);
      }, HOLD_MS);
      kept.timer.unref();
    };
  }

  private async start(kept: Kept): Promise<void> {
    const existing = kept.hold;
    if (existing) {
      const settled = await existing;
      if (!settled.isOver) return;
      if (kept.hold === existing) kept.hold = undefined;
    }
    if (!kept.hold) {
      const created = this.acquireLiveHold(kept.app);
      kept.hold = created;
      try {
        await created;
      } catch (error) {
        if (kept.hold === created) kept.hold = undefined;
        throw error;
      }
      return;
    }
    const settled = await kept.hold;
    if (settled.isOver) {
      throw new Error("could not keep background app behind the user's window");
    }
  }

  private async acquireLiveHold(app: GuardedApp): Promise<Hold> {
    const first = await this.holds.keepBack(app, this.events);
    if (!first.isOver) return first;
    const retry = await this.holds.keepBack(app, this.events);
    if (!retry.isOver) return retry;
    throw new Error("could not keep background app behind the user's window");
  }

  private async stop(kept: Kept): Promise<void> {
    const { hold } = kept;
    kept.hold = undefined;
    const resolved = await hold?.catch(() => undefined);
    await resolved?.end().catch(() => undefined);
  }
}
