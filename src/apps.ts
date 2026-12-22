// The windows there are, and computer_app: starting an app, bringing a window to the front, quitting and killing.
import { fail, num, windowArgs, type Args, type Desk, type Run } from "./desk.ts";
import { safeName } from "./labels.ts";
import { wrapScreenText } from "./policy.ts";
import { pause } from "./presence.ts";
import { Refused, type ToolOutcome } from "./protocol.ts";
import { together, type Reader } from "./reader.ts";
import { mainFirst, type AppWindow, type Target } from "./windows.ts";

const LAUNCH_WAIT_MS = 15_000;
/** An app without a window after this long is not going to show one by itself. */
const NO_WINDOW_MS = 5000;
const SETTLE_MS = 300;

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
    const lines = apps.flatMap(({ name, pid, windows: own }) =>
      own.map(({ windowId, title }) => {
        const isUsers = front?.pid === pid && front?.windowId === windowId;
        const isHidden = windows.known(windowId)?.isShown === false;
        const note = isUsers ? " (in front, the user's)" : isHidden ? " (not on the screen)" : "";
        return `${windowId} ${name} ${JSON.stringify(title)}${note}`;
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
    // The whole app goes, and with it what other agents are doing in it.
    desk.claimApp(run, target, action === "quit");
    if (action === "kill") desk.requireConsent(run, target, "app:kill", "kill_app");
    else desk.admit(run, target, `app:${action}`);
    const result = await {
      focus: () => this.focus(run, target),
      quit: () => {
        const keys = desk.platform === "darwin" ? ["cmd", "q"] : ["alt", "f4"];
        return desk.drive(run, "hotkey", { ...windowArgs(target), keys });
      },
      kill: () => desk.drive(run, "kill_app", { pid: target.pid }),
    }[action]();
    desk.audit(run, target, { type: "app", action, ok: !result.isError });
    return result.isError ? fail("driver_error", result.text) : { status: "ok", result: {} };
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
    await desk.windows.list();
    desk.claimApp(run, app, false);
    desk.admit(run, app, "app:launch");
    const byId = /^[\w-]+(\.[\w-]+)+$/.test(app.appId);
    const started = await desk.drive(
      run,
      "launch_app",
      byId ? { bundle_id: app.appId } : { name: app.name },
    );
    desk.audit(run, app, { type: "app", action: "launch", ok: !started.isError });
    if (started.isError) return fail("driver_error", started.text);

    const pid = num(started.data.pid);
    const window = pid === undefined ? undefined : await this.firstWindow(run, pid);
    if (!window) {
      const next = 'try {"tool":"press","key":"cmd+n"} or computer_list';
      return { status: "ok", result: { note: `${app.name} runs but has no window yet: ${next}` } };
    }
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
    return { status: "ok", result: together([await this.reader.read(run, window, {})]) };
  }

  /**
   * The app's main window, once it stays the same for a moment: while an app starts, its splash screen and the windows of a
   * first process it replaces come and go.
   */
  private async firstWindow(run: Run, pid: number): Promise<AppWindow | undefined> {
    const { desk } = this;
    const start = desk.now();
    let last: number | undefined;
    while (desk.now() - start < LAUNCH_WAIT_MS) {
      const main = mainFirst((await desk.drive(run, "list_windows", { pid })).data.windows)[0];
      if (main?.window_id !== undefined && main.window_id === last) {
        await desk.windows.list();
        const window = desk.windows.known(last);
        if (window) return window;
      }
      last = main?.window_id;
      if (last === undefined && desk.now() - start > NO_WINDOW_MS) return undefined;
      await pause(SETTLE_MS, run.signal);
    }
    return undefined;
  }
}
