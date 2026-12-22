// Keeps the apps agents work in behind the user's: one that opens a window may put itself in front, and what the user types
// would go on there. The native app does it (native/app/FrontGuard.swift), for as long as it is asked to.
import { HOLD_MS } from "./leases.ts";

export interface GuardedApp {
  readonly appId: string;
  readonly pid?: number | undefined;
}

export interface Hold {
  /** Whether it has ended by itself, as when the native app was started again. */
  readonly isOver: boolean;
  end(): Promise<void>;
}

/** What the native app does for as long as it is held to it. Each resolves once it does. */
export interface Holds {
  keepBack(app: GuardedApp): Promise<Hold>;
  /** Lets any app have the front, and keeps what the user types meanwhile for their own window. */
  letForward(): Promise<Hold>;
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

  constructor(holds: Holds) {
    this.holds = holds;
  }

  /** Resolves once the app is kept back, to what lets go of it a while later. */
  async keep(app: GuardedApp): Promise<() => void> {
    const key = `${app.appId} ${app.pid ?? ""}`;
    const kept: Kept = this.kept.get(key) ?? { app, uses: 0 };
    this.kept.set(key, kept);
    clearTimeout(kept.timer);
    kept.uses += 1;
    await this.start(kept);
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

  /** Runs something that puts one of these apps in front on purpose. */
  async lift<T>(work: () => Promise<T>): Promise<T> {
    const lift = await this.holds.letForward();
    try {
      return await work();
    } finally {
      await lift.end();
    }
  }

  private async start(kept: Kept): Promise<void> {
    const { hold } = kept;
    // Another call may have replaced it in the meantime.
    if (hold && (await hold).isOver && kept.hold === hold) kept.hold = undefined;
    kept.hold ??= this.holds.keepBack(kept.app);
    await kept.hold;
  }

  private async stop(kept: Kept): Promise<void> {
    const { hold } = kept;
    kept.hold = undefined;
    await (await hold)?.end();
  }
}
