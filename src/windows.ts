// The apps and windows an agent may work with, and which of them a tool call means.
import type { DriverResult } from "./driver/mcpStdio.ts";
import type { Front } from "./leases.ts";
import { isBlockedApp, plainName } from "./policy.ts";
import { Refused, type ComputerApp, type ToolOutcome } from "./protocol.ts";
import { redactSecrets } from "./redact.ts";
import { parseRect, type Rect } from "./outline.ts";

type Args = Readonly<Record<string, unknown>>;

/** An app a call is about. One that is not running has no pid, and a running one may have no window. */
export interface Target {
  readonly appId: string;
  readonly name: string;
  readonly pid?: number;
  readonly windowId?: number;
}

export interface AppWindow extends Target {
  readonly pid: number;
  readonly windowId: number;
  readonly title: string;
  /** Menus, tooltips and floating palettes sit above normal windows, which are on layer 0. */
  readonly layer: number;
  /** Not so while it is minimized or its app hidden. Apps also keep windows they have closed, such as a sheet. */
  readonly isShown: boolean;
  readonly bounds?: Rect;
}

/** Open and Save panels are on macOS's layer for modal panels. */
const MODAL_LAYER = 8;

/** A window to answer, not a menu, a tooltip or a hint that comes and goes. */
export const isDialog = ({ layer, title, bounds }: AppWindow) =>
  (layer === 0 || layer === MODAL_LAYER) &&
  Boolean(title || !bounds || (bounds.width >= 160 && bounds.height >= 80));

interface RawApp {
  readonly name?: string;
  readonly bundle_id?: string;
  readonly pid?: number;
  readonly running?: boolean;
  readonly active?: boolean;
  readonly launch_path?: string;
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
  readonly is_on_screen?: boolean;
  readonly space_ids?: readonly number[] | null;
}

const area = (w: RawWindow) => {
  const box = parseRect(w.bounds);
  return box ? box.width * box.height : 0;
};

/**
 * An app's main window first: normal windows before panels, visible before hidden, titled before untitled, then the
 * largest. Apps also keep windows nobody sees, such as a closed splash screen: those have no title, no Space or no size.
 */
export function mainFirst(raw: unknown): RawWindow[] {
  const windows = (Array.isArray(raw) ? raw : []) as RawWindow[];
  const spacesKnown = windows.some((w) => w.space_ids?.length);
  const neverShown = (w: RawWindow) =>
    w.is_on_screen === false &&
    (!w.title?.trim() || (spacesKnown && !w.space_ids?.length) || area(w) === 0);
  return windows
    .filter((w) => w.kind !== "window_sharing_indicator" && !neverShown(w))
    .toSorted(
      (a, b) =>
        (a.layer ?? 0) - (b.layer ?? 0) ||
        Number(a.is_on_screen === false) - Number(b.is_on_screen === false) ||
        Number(!a.title?.trim()) - Number(!b.title?.trim()) ||
        area(b) - area(a),
    );
}

export class WindowDirectory {
  /** Every window of the last listing, blocked apps included: the live view has to know what it must not show. */
  private targets = new Map<number, AppWindow>();
  /** The user's front window at the last listing. */
  front: Front | undefined;
  onList: () => void = () => undefined;
  private readonly read: (tool: string) => Promise<DriverResult>;

  constructor(read: (tool: string) => Promise<DriverResult>) {
    this.read = async (tool) => {
      const result = await read(tool);
      // An empty list would mean that every window is gone.
      const entries = tool === "list_windows" ? result.data.windows : result.data.apps;
      if (result.isError || !Array.isArray(entries)) throw new Error(`${tool} failed`);
      return result;
    };
  }

  known(windowId: number | undefined): AppWindow | undefined {
    return windowId === undefined ? undefined : this.targets.get(windowId);
  }

  /** All windows currently known from the last listing. */
  listCached(): AppWindow[] {
    return [...this.targets.values()];
  }

  /** The windows of an app in the last listing, its main window first. */
  ofApp(app: Pick<Target, "pid"> | Pick<Target, "appId">): AppWindow[] {
    return [...this.targets.values()].filter((window) =>
      "appId" in app ? window.appId === app.appId : window.pid === app.pid,
    );
  }

  /** Those on the screen at the last listing, of blocked apps too. */
  shown(): AppWindow[] {
    return [...this.targets.values()].filter((window) => window.isShown);
  }

  private listing = 0;
  private committedListing = 0;

  /** Lists open windows and returns both the filtered app list and an immutable snapshot of all shown windows. */
  async listSnapshot(): Promise<{ apps: ComputerApp[]; shown: AppWindow[] }> {
    const seq = ++this.listing;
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
    const ownWindows = windows.filter((w) => w.pid === pid && (!w.layer || w.layer === 8));
    const windowId = ownWindows.toSorted(
      (a, b) => (b.layer ?? 0) - (a.layer ?? 0) || (b.z_index ?? -1) - (a.z_index ?? -1),
    )[0]?.window_id;
    const targets = new Map<number, AppWindow>();
    for (const w of windows) {
      if (w.window_id === undefined || w.pid === undefined) continue;
      const name = w.app_name ?? `pid ${w.pid}`;
      const app = apps.get(w.pid) ?? { appId: name, name, pid: w.pid, windows: [] };
      apps.set(w.pid, app);
      const title = redactSecrets(w.title ?? "");
      app.windows.push({ windowId: w.window_id, title });
      const bounds = parseRect(w.bounds);
      targets.set(w.window_id, {
        appId: app.appId,
        name: app.name,
        pid: w.pid,
        windowId: w.window_id,
        title,
        layer: w.layer ?? 0,
        isShown: w.is_on_screen !== false,
        ...(bounds ? { bounds } : {}),
      });
    }
    // Only prevent older completions from overwriting a newer COMMITTED snapshot (a failing newer call never invalidates this one).
    if (seq >= this.committedListing) {
      this.committedListing = seq;
      this.front = pid === undefined ? undefined : { pid, windowId };
      this.targets = targets;
      this.onList();
    }
    return {
      apps: [...apps.values()].filter((app) => !isBlockedApp(app)),
      shown: [...targets.values()].filter((window) => window.isShown),
    };
  }

  async list(): Promise<ComputerApp[]> {
    return (await this.listSnapshot()).apps;
  }

  /** What the system knows an app as, running or not, by its id, name or path. */
  async installed(wanted: string): Promise<Target> {
    const name = plainName(wanted);
    const apps = ((await this.read("list_apps")).data.apps ?? []) as RawApp[];
    const same = (known: string | undefined) => known?.toLowerCase() === name.toLowerCase();
    const app =
      apps.find((a) => same(a.bundle_id)) ??
      apps.find((a) => same(a.name) || a.launch_path === wanted) ??
      // What its file is called stays the same in every language.
      apps.find((a) => {
        const cleaned = a.launch_path?.trim().replace(/^"([^"]+)"[\s\S]*$/, "$1") ?? "";
        const file = cleaned.split(/[\\/]/).at(-1)?.split(/\s+/)[0] ?? "";
        return same(plainName(file));
      });
    if (app) return { appId: app.bundle_id ?? app.name ?? name, name: app.name ?? name };
    // Not every place an app can be in is searched, so a plain name may still start one.
    if (!/[\\/]/.test(name)) return { appId: name, name };
    throw new Refused({
      status: "not_found",
      message: `${wanted} is not an installed app: give its name or id`,
    });
  }

  /**
   * The windows a call names, or its app's main window, or the app if it has none. An explicit window_id has to exist and
   * belong to the named app.
   */
  async resolve({ window_ids, ...args }: Args): Promise<Target[]> {
    const apps = await this.list();
    const ids = Array.isArray(window_ids) ? [...new Set(window_ids as number[])] : undefined;
    const app = await this.idOf(apps, args.app);
    const wanted = ids?.map((window_id): Args => ({ window_id })) ?? [{ ...args, app }];
    return wanted.map((one) => this.match(apps, one));
  }

  /** An app may be called something else on this Mac than everywhere else: Preview is Aperçu on a French one. */
  private async idOf(apps: ReadonlyArray<ComputerApp>, app: unknown): Promise<unknown> {
    if (typeof app !== "string" || isBlockedApp({ appId: plainName(app) })) return app;
    const name = plainName(app).toLowerCase();
    if (apps.some((one) => [one.appId, one.name].some((own) => own.toLowerCase() === name)))
      return app;
    const known = await this.installed(app).catch(() => undefined);
    return apps.some((one) => one.appId === known?.appId) ? known?.appId : app;
  }

  private match(apps: ReadonlyArray<ComputerApp>, args: Args): Target {
    const named = typeof args.app === "string" ? args.app : undefined;
    const app = named && plainName(named).toLowerCase();
    const windowId = typeof args.window_id === "number" ? args.window_id : undefined;
    if (app && isBlockedApp({ appId: app })) throw new Refused(blocked(named!));
    const match = apps.find(
      (a) =>
        (!app || a.appId.toLowerCase() === app || a.name.toLowerCase() === app) &&
        (windowId === undefined || a.windows.some((w) => w.windowId === windowId)),
    );
    if (!match) {
      const what = windowId === undefined ? `app ${named}` : `window ${windowId}`;
      throw new Refused({
        status: "not_found",
        message: `no running ${what}${windowId !== undefined && named ? ` of ${named}` : ""}: call computer_list`,
      });
    }
    const id = windowId ?? match.windows[0]?.windowId;
    if (id === undefined) return match;
    const current = this.known(id);
    if (!current || current.pid !== match.pid || current.appId !== match.appId) {
      throw new Refused({
        status: "not_found",
        message: `window ${id} changed: call computer_list`,
      });
    }
    return current;
  }
}

export const blocked = (name: string): ToolOutcome => ({
  status: "blocked",
  message: `${name} can never be operated by an agent`,
});
