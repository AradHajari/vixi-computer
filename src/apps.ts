// The windows there are, and computer_app: starting an app, bringing a window to the front, quitting and killing.
import { fail, num, windowArgs, type Args, type Desk, type Run } from "./desk.ts";
import { safeName } from "./labels.ts";
import { isBlockedApp, wrapScreenText } from "./policy.ts";
import { pause } from "./presence.ts";
import { PRIVATE_TITLE, privateInTitle } from "./private.ts";
import { Refused, type ToolOutcome } from "./protocol.ts";
import { together, type Reader } from "./reader.ts";
import { blocked, mainFirst, type AppWindow, type Target } from "./windows.ts";

const LAUNCH_WAIT_MS = 15_000;
/** An app without a window this long after its start is not going to show one by itself. */
const NO_WINDOW_MS = 5000;
/** How long an app gets to open one when it is asked to. */
const REOPEN_MS = 2000;
const QUIT_MS = 2000;
const SETTLE_MS = 300;

const NO_WINDOW = "runs without a window on the screen: quit it and launch it again";

export class Apps {
  private readonly desk: Desk;
  private readonly reader: Reader;

  constructor(desk: Desk, reader: Reader) {
    this.desk = desk;
    this.reader = reader;
  }

  async list(only: string | undefined): Promise<ToolOutcome> {
    const { windows } = this.desk;
    const filter = only?.toLowerCase();
    const apps = (await windows.list()).filter(
      (a) => !filter || a.appId.toLowerCase() === filter || a.name.toLowerCase().includes(filter),
    );
    const { front } = windows;
    const lines = apps.flatMap(({ appId, name, pid, windows: own }) =>
      own.map(({ windowId, title }) => {
        const isUsers = front?.pid === pid && front?.windowId === windowId;
        const isHidden = windows.known(windowId)?.isShown === false;
        const note = isUsers ? " (in front, the user's)" : isHidden ? " (not on the screen)" : "";
        const shown = privateInTitle({ appId, name }, title) ? PRIVATE_TITLE : title;
        return `${windowId} ${name} ${JSON.stringify(shown)}${note}`;
      }),
    );
    const idle = apps.filter((app) => app.windows.length === 0).map(({ name }) => name);
    if (filter && idle.length > 0) lines.push(`running without a window: ${idle.join(", ")}`);
    const text = lines.length > 0 ? lines.join("\n") : "no windows";
    return { status: "ok", result: { screen_text: wrapScreenText(text) } };
  }

  async act(run: Run, args: Args): Promise<ToolOutcome> {
    if (args.action === "launch") return this.launch(run, args.app as string);
    const { desk } = this;
    const target = (await desk.windows.resolve(args))[0]!;
    const action = args.action as "focus" | "quit" | "kill";
    // Check blocked apps and user Stop/write leases before asking consent or starting a 60s FrontGuard hold.
    if (isBlockedApp(target)) throw new Refused(blocked(target.name));
    desk.checkApp(run, target, action === "quit" || action === "kill");
    if (action === "kill") desk.requireConsent(run, target, "app:kill", "kill_app");
    else desk.admit(run, target, `app:${action}`);
    desk.claimApp(run, target, action === "quit" || action === "kill");
    const result = await {
      focus: () => this.focus(run, target),
      quit: () => this.quit(run, target),
      kill: () => desk.drive(run, "kill_app", { pid: target.pid }),
    }[action]();
    desk.audit(run, target, { type: "app", action, ok: !result.isError });
    if (result.isError) return fail("driver_error", result.text);
    if (action !== "quit" || (await this.hasQuit(run, target))) return { status: "ok", result: {} };
    const note = `${target.name} has not quit yet and may be asking something: call computer_list`;
    return { status: "ok", result: { note } };
  }

  private async quit(run: Run, target: Target): Promise<{ isError: boolean; text: string }> {
    const { dock, platform } = this.desk;
    if (!dock || target.pid === undefined) {
      const keys = platform === "darwin" ? ["cmd", "q"] : ["alt", "f4"];
      return this.desk.drive(run, "hotkey", { ...windowArgs(target), keys });
    }
    return dock.quit(target.pid).then(
      () => ({ isError: false, text: "" }),
      (error: Error) => ({ isError: true, text: error.message }),
    );
  }

  private async hasQuit(run: Run, { pid }: Target): Promise<boolean> {
    for (const until = this.desk.now() + QUIT_MS; ; await pause(SETTLE_MS, run.signal)) {
      if (!(await this.desk.windows.list()).some((app) => app.pid === pid)) return true;
      if (this.desk.now() >= until) return false;
    }
  }

  /** In a pause of the user's, or what they are typing would go on in this window. */
  private focus(run: Run, target: Target) {
    const bring = async () => {
      const result = await this.desk.drive(run, "bring_to_front", windowArgs(target));
      if (result.isError) throw new Refused(fail("driver_error", result.text));
      return result;
    };
    return this.desk.inForeground(run, target, bring, { stays: true });
  }

  private async launch(run: Run, wanted: string): Promise<ToolOutcome> {
    const { desk } = this;
    // Its name may be a translation or a path, so what it may do is decided by what the system knows it as.
    const app = await desk.windows.installed(wanted);
    const wasRunning = (await desk.windows.list()).some(({ appId }) => appId === app.appId);
    desk.admit(run, app, "app:launch");
    desk.claimApp(run, app, false);
    const byId = desk.platform === "darwin" && /^[\w-]+(\.[\w-]+)+$/.test(app.appId);
    // Some apps put a window that is there on top when they are opened again, which is over the user's.
    const [main] = desk.windows.ofApp(app);
    const started = main?.isShown
      ? { isError: false, text: "", data: { pid: main.pid } }
      : await desk.drive(run, "launch_app", byId ? { bundle_id: app.appId } : { name: app.name });
    desk.audit(run, app, { type: "app", action: "launch", ok: !started.isError });
    if (started.isError) return fail("driver_error", started.text);

    const pid = num(started.data.pid);
    const patience = wasRunning ? 0 : NO_WINDOW_MS;
    const window = pid === undefined ? undefined : await this.firstWindow(run, pid, patience);
    if (!window) return { status: "ok", result: { note: `${app.name} ${NO_WINDOW}` } };
    // Known by its window now, which may be of another app than its name said.
    try {
      desk.take(run, [window], "app:launch", true);
    } catch (error) {
      // With a question for an answer the app would be launched again.
      if (!(error instanceof Refused) || error.outcome.status !== "consent_required") throw error;
      return {
        status: "ok",
        result: { note: `window ${window.windowId} is open: ${error.reason}` },
      };
    }
    const label = desk.words.open.replace("{0}", () => safeName(app.name));
    await desk.show(run, window, { action: "move", label });
    const reading = together([await this.reader.read(run, window, {})]);
    // It is minimized, or an app keeps it that has closed it.
    const note = window.isShown ? {} : { note: `${app.name} ${NO_WINDOW}` };
    return { status: "ok", result: { ...reading, ...note } };
  }

  /**
   * The app's main window, once it stays the same for a moment: while an app starts, its splash screen and the windows of a
   * first process it replaces come and go. An app that shows none after `patience` ms is asked for one, once.
   */
  private async firstWindow(
    run: Run,
    pid: number,
    patience: number,
  ): Promise<AppWindow | undefined> {
    const { desk } = this;
    const start = desk.now();
    let until = start + patience;
    let isAsked = !desk.dock;
    let last: number | undefined;
    while (desk.now() - start < LAUNCH_WAIT_MS) {
      const main = mainFirst((await desk.drive(run, "list_windows", { pid })).data.windows)[0];
      const id = main?.window_id;
      const isShown = main?.is_on_screen !== false;
      if (id !== undefined && id === last && (isShown || (isAsked && desk.now() >= until))) {
        await desk.windows.listWindows();
        const window = desk.windows.known(id);
        if (window) return window;
      }
      if ((id === undefined || !isShown) && desk.now() >= until) {
        if (isAsked && id === undefined) return undefined;
        if (!isAsked) {
          isAsked = true;
          until = desk.now() + REOPEN_MS;
          await desk.dock?.reopen(pid).catch(() => undefined);
        }
      }
      last = id;
      await pause(SETTLE_MS, run.signal);
    }
    return undefined;
  }
}
