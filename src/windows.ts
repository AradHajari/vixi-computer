// The apps and windows an agent may work with, and which of them a tool call means.
import { Closings, type Place } from "./closings.ts";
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
  readonly spaceIds?: ReadonlyArray<number>;
  /** How many had been closed when it was listed. */
  readonly closings: number;
}

/** Open and Save panels are on macOS's layer for modal panels. */
const MODAL_LAYER = 8;

type ToolbarCandidate = Pick<
  AppWindow,
  "windowId" | "pid" | "layer" | "title" | "bounds" | "isShown" | "spaceIds"
>;

function sharesSpace(
  a: ReadonlyArray<number> | undefined,
  b: ReadonlyArray<number> | undefined,
): boolean {
  if (!a?.length || !b?.length) return true;
  return a.some((id) => b.includes(id));
}

/**
 * macOS native fullscreen splits a window into a main content window plus untitled layer-0 toolbar/chrome
 * overlay windows (e.g. NSToolbarFullScreenWindow, Chrome's tab/omnibox strips) that span the same width
 * along or just above its top edge. Returns the owning main content window when `window` is such a strip.
 */
export function fullscreenToolbarOwner<T extends ToolbarCandidate>(
  window: T,
  peers: ReadonlyArray<T>,
  isDarwin = process.platform === "darwin",
): T | undefined {
  if (!isDarwin || window.layer !== 0 || window.title.trim() !== "" || !window.bounds) {
    return undefined;
  }
  const { x, y, width, height } = window.bounds;
  if (height <= 0 || height > 220) return undefined;
  return peers.find((peer) => {
    if (
      peer.windowId === window.windowId ||
      peer.pid !== window.pid ||
      peer.layer !== 0 ||
      !peer.isShown ||
      !peer.bounds ||
      peer.title.trim() === ""
    ) {
      return false;
    }
    if (!sharesSpace(window.spaceIds, peer.spaceIds)) return false;
    const sameSpan = Math.abs(peer.bounds.x - x) <= 2 && Math.abs(peer.bounds.width - width) <= 2;
    const isWide = peer.bounds.width >= 600;
    const muchTaller = peer.bounds.height >= Math.max(240, height * 2);
    // Covers stacked strips (e.g. Chrome tab strip y=33..74 above content y=121) and revealed menu-bar shifts (y=30 over y=0).
    const atTopBand = y <= peer.bounds.y + 40 && y + height >= peer.bounds.y - 220;
    return sameSpan && isWide && muchTaller && atTopBand;
  });
}

export function isFullscreenToolbar(
  window: ToolbarCandidate,
  peers: ReadonlyArray<ToolbarCandidate>,
  isDarwin = process.platform === "darwin",
): boolean {
  return fullscreenToolbarOwner(window, peers, isDarwin) !== undefined;
}

/** A window to answer, not a menu, a tooltip, a fullscreen toolbar chrome strip, or a hint that comes and goes. */
export const isDialog = (
  window: AppWindow,
  peers: ReadonlyArray<AppWindow> = [],
  isDarwin = process.platform === "darwin",
) =>
  (window.layer === 0 || window.layer === MODAL_LAYER) &&
  !isFullscreenToolbar(window, peers, isDarwin) &&
  Boolean(
    window.title || !window.bounds || (window.bounds.width >= 160 && window.bounds.height >= 80),
  );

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

/** So long after its first window, the driver may not know a process as an app yet. */
const STARTING_MS = 10_000;
/** What the driver has said about all apps counts at most as long. */
const APPS_MS = 60_000;

/** A process that has a window. */
interface Process {
  readonly pid: number | undefined;
  readonly since: number;
  /** Whether the driver has said which app it is. */
  isNamed: boolean;
}

const isRunning = ({ running, pid }: RawApp) => running !== false && pid !== undefined && pid > 0;

interface Snapshot {
  readonly apps: ComputerApp[];
  readonly shown: AppWindow[];
  /** Whether the driver was asked about all apps for it. */
  readonly isFresh: boolean;
  /** Whether the driver has said of every window which app it is of. */
  readonly isNamed: boolean;
}

const isSame = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

/** The apps with this very id, which may end in ".app" on a Mac, or else those with this name, where such an ending is a file's. */
function appsCalled(apps: ReadonlyArray<ComputerApp>, wanted: string): ComputerApp[] {
  // One without an id has its name for one.
  const exact = apps.filter(({ appId, name }) => appId !== name && isSame(appId, wanted));
  if (exact.length > 0) return exact;
  const name = plainName(wanted);
  return apps.filter((app) =>
    [app.appId, app.name].some((own) => isSame(own.replace(/\.exe$/i, ""), name)),
  );
}

export class WindowDirectory {
  /** Selectable windows of the last listing, blocked apps included (fullscreen toolbar strips excluded). */
  private targets = new Map<number, AppWindow>();
  /** Those that the apps still have, but that no longer count as open: minimized, or closed and kept. */
  private outOfSight = new Map<number, AppWindow>();
  /** Raw shown windows of the last listing (including strips) so full-screen privacy checks stay complete. */
  private rawShown: AppWindow[] = [];
  /** Maps macOS fullscreen toolbar strip windowIds to their owning main content windowId. */
  private stripOwners = new Map<number, number>();
  /** The user's front window at the last listing. */
  front: Front | undefined;
  /** After each listing, with the windows that their apps no longer have. */
  onList: (gone: ReadonlyArray<AppWindow>) => void = () => undefined;
  readonly closings = new Closings();
  /** All apps, as the driver had them when it was last asked. */
  private apps: { readonly raw: RawApp[]; readonly at: number } | undefined;
  /** By number and name, those of the last listing: another process may get the number of one that has ended. */
  private processes = new Map<string, Process>();
  private readonly read: (tool: string) => Promise<DriverResult>;
  private readonly isDarwin: boolean;

  constructor(read: (tool: string) => Promise<DriverResult>, platform = process.platform) {
    this.isDarwin = platform === "darwin";
    this.read = async (tool) => {
      const result = await read(tool);
      // An empty list would mean that every window is gone.
      const entries = tool === "list_windows" ? result.data.windows : result.data.apps;
      if (result.isError || !Array.isArray(entries)) throw new Error(`${tool} failed`);
      return result;
    };
  }

  known(windowId: number | undefined): AppWindow | undefined {
    if (windowId === undefined) return undefined;
    const direct = this.targets.get(windowId);
    if (direct) return direct;
    const ownerId = this.stripOwners.get(windowId);
    return ownerId === undefined ? undefined : this.targets.get(ownerId);
  }

  /**
   * The window itself, never the one that it is a strip of, and also when it is out of sight: an agent goes on working in a
   * window that the user has minimized.
   */
  itself(windowId: number): AppWindow | undefined {
    return this.targets.get(windowId) ?? this.outOfSight.get(windowId);
  }

  /** The strips of a window in full screen, which may have been windows of their own before. */
  stripsOf(windowId: number): number[] {
    return [...this.stripOwners].flatMap(([id, owner]) => (owner === windowId ? [id] : []));
  }

  /** It has been closed, though its app may keep it. */
  forget(window: Place): void {
    this.closings.end(window);
    for (const windows of [this.targets, this.outOfSight])
      if (windows.get(window.windowId)?.pid === window.pid) windows.delete(window.windowId);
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
    return this.rawShown;
  }

  /** One listing after the other, so that none leaves something older behind. */
  private listing: Promise<unknown> = Promise.resolve();

  /**
   * Lists open windows and returns both the filtered app list and an immutable snapshot of all shown windows. `isQuick`: the
   * windows are what counts. Then apps without windows, and the front one, may be old.
   */
  listSnapshot(isQuick = false): Promise<Snapshot> {
    const listed = this.listing.then(() => this.listNow(isQuick));
    this.listing = listed.catch(() => undefined);
    return listed;
  }

  /**
   * Which apps there are. The driver looks through all that are installed for that, which takes most of a second on Windows.
   * With `isQuick` it is asked only if it has not named the process of a window yet: which app a process is never changes.
   */
  private async appsFor(windows: ReadonlyArray<RawWindow>, isQuick: boolean) {
    const now = performance.now();
    const byKey = new Map(
      windows.map(({ pid, app_name }) => {
        const key = `${pid} ${app_name}`;
        return [key, this.processes.get(key) ?? { pid, since: now, isNamed: false }];
      }),
    );
    const processes = [...byKey.values()];
    const isNamed = () => processes.every((process) => process.isNamed);
    // Some windows are of no app that the driver knows.
    const isStarting = processes.some((one) => !one.isNamed && now - one.since <= STARTING_MS);
    if (isQuick && this.apps && now - this.apps.at < APPS_MS && !isStarting) {
      this.processes = byKey;
      return { apps: this.apps.raw, isFresh: false, isNamed: isNamed() };
    }
    const raw = (await this.read("list_apps")).data.apps as RawApp[];
    // On a Mac, a name alone is one in the user's language. On Windows, most programs have no id.
    const isKnown = (app: RawApp) => isRunning(app) && (!this.isDarwin || Boolean(app.bundle_id));
    const known = new Set(raw.filter(isKnown).map(({ pid }) => pid));
    for (const process of processes) process.isNamed = known.has(process.pid);
    // Together, and only now: without an answer, the next listing has to ask again.
    this.apps = { raw, at: now };
    this.processes = byKey;
    return { apps: raw, isFresh: true, isNamed: isNamed() };
  }

  private async listNow(isQuick: boolean): Promise<Snapshot> {
    const closings = this.closings.count;
    const windowsResult = await this.read("list_windows");
    // The apps after the windows, so that the app of each window is there.
    const {
      apps: rawApps,
      isFresh,
      isNamed,
    } = await this.appsFor(windowsResult.data.windows as RawWindow[], isQuick);
    const apps = new Map<
      number,
      ComputerApp & { windows: Array<ComputerApp["windows"][number]> }
    >();
    for (const app of rawApps.filter(isRunning)) {
      const pid = app.pid!;
      const name = app.name ?? app.bundle_id ?? `pid ${pid}`;
      apps.set(pid, { appId: app.bundle_id ?? name, name, pid, windows: [] });
    }
    const windows = mainFirst(windowsResult.data.windows);
    const allTargets: AppWindow[] = [];
    for (const w of windows) {
      if (w.window_id === undefined || w.pid === undefined) continue;
      const name = w.app_name ?? `pid ${w.pid}`;
      const app = apps.get(w.pid) ?? { appId: name, name, pid: w.pid, windows: [] };
      apps.set(w.pid, app);
      const title = redactSecrets(w.title ?? "");
      const bounds = parseRect(w.bounds);
      const spaceIds =
        Array.isArray(w.space_ids) && w.space_ids.length > 0 ? w.space_ids : undefined;
      allTargets.push({
        appId: app.appId,
        name: app.name,
        pid: w.pid,
        windowId: w.window_id,
        title,
        layer: w.layer ?? 0,
        isShown: w.is_on_screen !== false,
        closings,
        ...(bounds ? { bounds } : {}),
        ...(spaceIds ? { spaceIds } : {}),
      });
    }
    const stripOwners = new Map<number, number>();
    if (this.isDarwin) {
      for (const candidate of allTargets) {
        const owner = fullscreenToolbarOwner(candidate, allTargets, true);
        if (owner) stripOwners.set(candidate.windowId, owner.windowId);
      }
    }
    const targets = new Map<number, AppWindow>();
    for (const target of allTargets) {
      if (stripOwners.has(target.windowId)) continue;
      targets.set(target.windowId, target);
      apps.get(target.pid)?.windows.push({ windowId: target.windowId, title: target.title });
    }
    if (isFresh) {
      const pid = rawApps.find((app) => app.active)?.pid;
      const ownWindows = windows.filter(
        (w) =>
          w.pid === pid &&
          (!w.layer || w.layer === 8) &&
          (w.window_id === undefined || !stripOwners.has(w.window_id)),
      );
      const windowId = ownWindows.toSorted(
        (a, b) => (b.layer ?? 0) - (a.layer ?? 0) || (b.z_index ?? -1) - (a.z_index ?? -1),
      )[0]?.window_id;
      this.front = pid === undefined ? undefined : { pid, windowId };
    }
    const rawShown = allTargets.filter((window) => window.isShown);
    const outOfSight = new Map<number, AppWindow>();
    for (const { window_id: id, pid } of windowsResult.data.windows as RawWindow[]) {
      if (id === undefined || targets.has(id) || stripOwners.has(id)) continue;
      const before = this.targets.get(id) ?? this.outOfSight.get(id);
      if (before?.pid === pid) outOfSight.set(id, { ...before!, isShown: false });
    }
    const isMissing =
      (from: ReadonlyMap<number, AppWindow>) =>
      ({ windowId, pid }: AppWindow) =>
        from.get(windowId)?.pid !== pid && !stripOwners.has(windowId);
    const left = [...this.targets.values()].filter(isMissing(targets));
    const gone = [...left, ...this.outOfSight.values()]
      .filter(isMissing(outOfSight))
      .filter(isMissing(targets));
    this.outOfSight = outOfSight;
    this.targets = targets;
    this.rawShown = rawShown;
    this.stripOwners = stripOwners;
    // One that is only out of sight may come back with something else in it, too.
    for (const window of left) this.closings.add(window);
    this.onList(gone);
    return {
      apps: [...apps.values()].filter((app) => !isBlockedApp(app)),
      shown: rawShown,
      isFresh,
      isNamed,
    };
  }

  async list(): Promise<ComputerApp[]> {
    return (await this.listSnapshot()).apps;
  }

  /** The same for those who only want to know which windows there are. */
  async listWindows(): Promise<ComputerApp[]> {
    return (await this.listSnapshot(true)).apps;
  }

  /** What the system knows an app as, running or not, by its id, name or path. */
  async installed(wanted: string): Promise<Target> {
    const name = plainName(wanted);
    const apps = ((await this.read("list_apps")).data.apps ?? []) as RawApp[];
    const same = (known: string | undefined) => isSame(known, name);
    const app =
      apps.find((a) => isSame(a.bundle_id, wanted)) ??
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
    const ids = Array.isArray(window_ids) ? [...new Set(window_ids as number[])] : undefined;
    const quick = await this.listSnapshot(true);
    const named = ids ?? [args.window_id];
    const own =
      typeof args.app === "string"
        ? appsCalled(quick.apps, args.app)
        : quick.apps.filter((one) => one.windows.some(({ windowId }) => named.includes(windowId)));
    // An app without a window may have been started or have ended meanwhile.
    const isThere = own.length > 0 && own.every(({ windows }) => windows.length > 0);
    // Before the agent may touch windows, now or in a later step, the driver is asked again about those of apps that it has not
    // named: they may be of one that is blocked.
    const isEnough = quick.isFresh || (quick.isNamed && isThere);
    const apps = isEnough ? quick.apps : await this.list();
    const app = await this.idOf(apps, args.app);
    const wanted = ids?.map((window_id): Args => ({ window_id })) ?? [{ ...args, app }];
    return wanted.map((one) => this.match(apps, one));
  }

  /** An app may be called something else on this Mac than everywhere else: Preview is Aperçu on a French one. */
  private async idOf(apps: ReadonlyArray<ComputerApp>, app: unknown): Promise<unknown> {
    if (typeof app !== "string" || isBlockedApp({ appId: plainName(app) })) return app;
    if (appsCalled(apps, app).length > 0) return app;
    const known = await this.installed(app).catch(() => undefined);
    return apps.some((one) => one.appId === known?.appId) ? known?.appId : app;
  }

  private match(apps: ReadonlyArray<ComputerApp>, args: Args): Target {
    const named = typeof args.app === "string" ? args.app : undefined;
    const rawWindowId = typeof args.window_id === "number" ? args.window_id : undefined;
    const windowId =
      rawWindowId !== undefined ? (this.stripOwners.get(rawWindowId) ?? rawWindowId) : undefined;
    if (named && isBlockedApp({ appId: plainName(named) })) throw new Refused(blocked(named));
    const match = (named ? appsCalled(apps, named) : apps).find(
      (a) => windowId === undefined || a.windows.some((w) => w.windowId === windowId),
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
