// The apps and windows an agent may work with, and which of them a tool call means.
import type { DriverResult } from "./driver/mcpStdio.ts";
import type { Front } from "./leases.ts";
import { isBlockedApp } from "./policy.ts";
import type { ComputerApp, ToolOutcome } from "./protocol.ts";
import { redactSecrets } from "./redact.ts";
import { parseRect, type Rect } from "./windowMemory.ts";

type Args = Readonly<Record<string, unknown>>;

export interface WindowTarget {
  readonly appId: string;
  readonly name: string;
  readonly pid?: number;
  readonly windowId?: number;
  readonly bounds?: Rect;
}

interface RawApp {
  readonly name?: string;
  readonly bundle_id?: string;
  readonly pid?: number;
  readonly running?: boolean;
  readonly active?: boolean;
}

interface RawWindow {
  readonly window_id?: number;
  readonly pid?: number;
  readonly title?: string;
  readonly app_name?: string;
  readonly kind?: string;
  readonly layer?: number;
  readonly bounds?: unknown;
  /** Higher is nearer to the user. */
  readonly z_index?: number | null;
}

const area = (w: RawWindow) => {
  const box = parseRect(w.bounds);
  return box ? box.width * box.height : 0;
};

/** An app's main window first: normal windows before panels, titled before untitled, then the largest. */
export function mainFirst(raw: unknown): RawWindow[] {
  return ((Array.isArray(raw) ? raw : []) as RawWindow[])
    .filter((w) => w.kind !== "window_sharing_indicator")
    .toSorted(
      (a, b) =>
        (a.layer ?? 0) - (b.layer ?? 0) ||
        Number(!a.title?.trim()) - Number(!b.title?.trim()) ||
        area(b) - area(a),
    );
}

export class WindowDirectory {
  /** Every window of the last listing, blocked apps included: the live view has to know what it must not show. */
  private targets = new Map<number, WindowTarget>();
  /** The user's front window at the last listing. */
  front: Front | undefined;
  private readonly read: (tool: string) => Promise<DriverResult>;

  constructor(read: (tool: string) => Promise<DriverResult>) {
    this.read = read;
  }

  known(windowId: number): WindowTarget | undefined {
    return this.targets.get(windowId);
  }

  async list(): Promise<ComputerApp[]> {
    const [appsResult, windowsResult] = await Promise.all([
      this.read("list_apps"),
      this.read("list_windows"),
    ]);
    const apps = new Map<
      number,
      ComputerApp & { windows: Array<ComputerApp["windows"][number]> }
    >();
    const rawApps = (appsResult.data.apps ?? []) as RawApp[];
    for (const app of rawApps) {
      if (app.running === false || !app.pid || app.pid <= 0) continue;
      const name = app.name ?? app.bundle_id ?? `pid ${app.pid}`;
      apps.set(app.pid, { appId: app.bundle_id ?? name, name, pid: app.pid, windows: [] });
    }
    const windows = mainFirst(windowsResult.data.windows);
    const pid = rawApps.find((app) => app.active)?.pid;
    const windowId = windows
      .filter((w) => w.pid === pid && !w.layer)
      .toSorted((a, b) => (b.z_index ?? -1) - (a.z_index ?? -1))[0]?.window_id;
    this.front = pid === undefined ? undefined : { pid, windowId };
    const targets = new Map<number, WindowTarget>();
    for (const w of windows) {
      if (w.window_id === undefined || w.pid === undefined) continue;
      const name = w.app_name ?? `pid ${w.pid}`;
      const app = apps.get(w.pid) ?? { appId: name, name, pid: w.pid, windows: [] };
      apps.set(w.pid, app);
      app.windows.push({ windowId: w.window_id, title: redactSecrets(w.title ?? "") });
      const bounds = parseRect(w.bounds);
      targets.set(w.window_id, {
        appId: app.appId,
        name: app.name,
        pid: w.pid,
        windowId: w.window_id,
        ...(bounds ? { bounds } : {}),
      });
    }
    this.targets = targets;
    return [...apps.values()].filter((app) => !isBlockedApp(app));
  }

  /** The window a call names, or its app's main window. An explicit window_id has to exist and belong to the named app. */
  async resolve(args: Args): Promise<WindowTarget | ToolOutcome> {
    const named = typeof args.app === "string" ? args.app : undefined;
    const app = named?.toLowerCase();
    const windowId = typeof args.window_id === "number" ? args.window_id : undefined;
    if (app && isBlockedApp({ appId: app })) return blocked(named!);
    const match = (await this.list()).find(
      (a) =>
        (!app || a.appId.toLowerCase() === app || a.name.toLowerCase() === app) &&
        (windowId === undefined || a.windows.some((w) => w.windowId === windowId)),
    );
    if (!match) {
      const what = windowId === undefined ? `app ${named}` : `window ${windowId}`;
      return {
        status: "not_found",
        message: `no running ${what}${windowId !== undefined && named ? ` of ${named}` : ""}: call computer_list`,
      };
    }
    const window = windowId ?? match.windows[0]?.windowId;
    return (window === undefined ? undefined : this.targets.get(window)) ?? match;
  }
}

export const blocked = (name: string): ToolOutcome => ({
  status: "blocked",
  message: `${name} can never be operated by an agent`,
});
