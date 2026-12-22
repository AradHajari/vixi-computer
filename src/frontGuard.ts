// Keeps the apps agents work in behind the user's: one that opens a window may put itself in front, and what the user types
// would go on there. The native app does it (native/app/FrontGuard.swift), for as long as it is asked to.

/** How long after a call its app may still be opening something. */
const LINGER_MS = 5000;

export interface GuardedApp {
  readonly appId: string;
  readonly pid?: number | undefined;
}

export interface Hold {
  /** Whether it has ended by itself, as when the native app was started again. */
  readonly isOver: boolean;
  end(): Promise<void>;
}

/** Keeps an app back until the hold ends. Resolves once it does. */
export type KeepBack = (app: GuardedApp) => Promise<Hold>;

interface Kept {
  readonly app: GuardedApp;
  uses: number;
  hold?: Promise<Hold> | undefined;
  timer?: ReturnType<typeof setTimeout>;
}

export class FrontGuard {
  private readonly kept = new Map<string, Kept>();
  private readonly keepBack: KeepBack;
  private isLifted = false;

  constructor(keepBack: KeepBack) {
    this.keepBack = keepBack;
  }

  /** Resolves once the app is kept back, to what lets go of it a while later. */
  async keep(app: GuardedApp): Promise<() => void> {
    const key = `${app.appId} ${app.pid ?? ""}`;
    const kept: Kept = this.kept.get(key) ?? { app, uses: 0 };
    this.kept.set(key, kept);
    clearTimeout(kept.timer);
    kept.uses += 1;
    if (!this.isLifted) await this.start(kept);
    return () => {
      kept.uses -= 1;
      if (kept.uses > 0) return;
      kept.timer = setTimeout(() => {
        this.kept.delete(key);
        void this.stop(kept);
      }, LINGER_MS);
      kept.timer.unref();
    };
  }

  /** Runs something that puts one of these apps in front on purpose. */
  async lift<T>(work: () => Promise<T>): Promise<T> {
    this.isLifted = true;
    const all = () => [...this.kept.values()];
    await Promise.all(all().map((kept) => this.stop(kept)));
    try {
      return await work();
    } finally {
      this.isLifted = false;
      await Promise.all(all().map((kept) => this.start(kept)));
    }
  }

  private async start(kept: Kept): Promise<void> {
    const before = await kept.hold;
    if (!before || before.isOver) kept.hold = this.keepBack(kept.app);
    await kept.hold;
  }

  private async stop(kept: Kept): Promise<void> {
    const { hold } = kept;
    kept.hold = undefined;
    await (await hold)?.end();
  }
}
