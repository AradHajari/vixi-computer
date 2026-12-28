// Reads windows for an agent: the outline or what changed in it, and a picture where that is asked for or all there is.
import { observeBridgeSupplement } from "./bridges/index.ts";
import { setupActions } from "./consent.ts";
import { fail, refusePrivate, windowArgs, type Args, type Desk, type Run } from "./desk.ts";
import { requireSingleWindow, requireWindowTree } from "./driver/linux.ts";
import { DriverTransportError, type DriverResult } from "./driver/mcpStdio.ts";
import { isBlank, outlineOf, write, writeChanges, type Outline } from "./outline.ts";
import { wrapScreenText } from "./policy.ts";
import { orStopped, pause } from "./presence.ts";
import { kindOf, privateIn, privateInTitle } from "./private.ts";
import { Refused, type Read } from "./protocol.ts";
import { frameHash } from "./stream.ts";
import { imageSize, type Recorded } from "./windowMemory.ts";
import type { AppWindow } from "./windows.ts";

const MAX_ELEMENTS = 1500;
const TREE = { tree_format: "elements", max_elements: MAX_ELEMENTS };
const MAX_CHARS = 12_000;
/** Beyond this share of the outline, a list of changes is no shorter to read than the outline itself. */
const MOSTLY_NEW = 0.6;
const REPAIRS = 2;

export interface Look {
  /** Undefined: only of a window that says nothing about what is in it. */
  readonly screenshot?: boolean | undefined;
  readonly highRes?: boolean | undefined;
  readonly query?: string | undefined;
  readonly maxChars?: number | undefined;
  /** Only what is different from the last read, if there was one. */
  readonly changes?: boolean | undefined;
}

export interface Reading {
  readonly text: string;
  readonly image?: NonNullable<DriverResult["image"]>;
  /** Whether anything is different from the last read. */
  readonly changed: boolean;
  /** There was something in it at the last read, and there is nothing now: it is closing. */
  readonly emptied?: boolean;
}

/** Several readings as one answer. */
export const together = (readings: ReadonlyArray<Reading>): Read => {
  const screenshots = readings.flatMap(({ image }) => image ?? []);
  return {
    screen_text: wrapScreenText(readings.map(({ text }) => text).join("\n\n")),
    ...(screenshots.length > 0 ? { screenshots } : {}),
  };
};

/** What a window was like, and which run of the driver says so. */
interface DriverState extends DriverResult {
  readonly generation: number;
}

/** macOS keeps a dead line to an app that replaced itself while it was starting, and only a new driver gets another one. */
const isCutOff = (result: DriverResult) => isUnread(result) && /-25204/.test(whyUnread(result));

const whyUnread = ({ data }: DriverResult) => String(data.degraded_reason);

const isUnprovenShot = (result: DriverResult) =>
  (result.data.screenshot_error as { code?: string } | undefined)?.code ===
  "surface_identity_unproven";

/** The driver did not get to what is in a window, which is not the same as an app that says nothing about it. */
export const isUnread = (result: DriverResult) =>
  (result.data.degraded === true &&
    /ax_window_unresolved|identity_unproven|app_unresponsive|ax_timeout/.test(whyUnread(result))) ||
  isUnprovenShot(result);

export const isGone = ({ text }: DriverResult) =>
  /is not a live window|window_id_not_found/.test(text);

/** Whether an error represents an abort/stop cancellation that must never be swallowed. */
export const isAbortError = (error: unknown): boolean =>
  (error instanceof DriverTransportError && error.code === "aborted") ||
  (typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError");

/** The window closed before it could be read. */
export class WindowGone extends Refused {
  constructor({ windowId }: AppWindow) {
    super({ status: "not_found", message: `window ${windowId} is gone: call computer_list` });
  }
}

export class Reader {
  private readonly desk: Desk;
  private readonly repairs = new Map<number, number>();

  constructor(desk: Desk) {
    this.desk = desk;
  }

  private checkTarget(window: AppWindow) {
    if (this.desk.platform === "linux")
      requireSingleWindow(window, this.desk.windows.ofApp(window));
  }

  /** Inspect the current document on the system session so the agent's element tokens stay valid. */
  async checkWindow(
    window: AppWindow,
    {
      signal,
      picture = false,
      initialProbe,
      alreadyProbed = false,
    }: {
      signal?: AbortSignal;
      picture?: boolean;
      initialProbe?: import("./appClient.ts").WindowProbe | undefined;
      alreadyProbed?: boolean;
    } = {},
  ) {
    this.checkTarget(window);
    // On macOS, cua-driver's get_window_state omits AXDocument; probe metadata in parallel unless already verified.
    const metaPromise =
      initialProbe?.documentKnown === true
        ? Promise.resolve(initialProbe)
        : this.desk.windowState
          ? this.desk
              .windowState({ pid: window.pid, windowId: window.windowId }, signal)
              .catch((error: unknown) => {
                if (signal?.aborted || isAbortError(error)) throw error;
                return undefined;
              })
          : Promise.resolve(undefined);
    const [state, probe] = await Promise.all([
      this.desk.system(
        "get_window_state",
        {
          ...windowArgs(window),
          ...TREE,
          ...(picture ? this.pictureArgs({}) : { include_screenshot: false }),
        },
        signal ? { signal } : undefined,
      ),
      metaPromise,
    ]);
    signal?.throwIfAborted();
    await checkReadable(this.desk, window, state, signal, false, probe, alreadyProbed);
    return state;
  }

  /**
   * Live privacy check before a step. Fails when there is something private in the window, or no telling. Resolves with whether
   * the window has said which document is open in it.
   * - For macOS `letters` apps (Mail/chat): checks live CG/AX titles and AXDocument without scanning message subjects.
   * - For macOS `other` apps: uses the native live AX/CG probe (blank-window proof or bounded structured evidence walk
   *   judged by TypeScript's `privateIn()`), always failing closed to full `checkWindow()` on any sheet, web area,
   *   AX error or budget overrun.
   */
  async checkBeforeStep(
    window: AppWindow,
    {
      signal,
      fast = false,
      structured = false,
    }: { signal?: AbortSignal; fast?: boolean; structured?: boolean } = {},
  ): Promise<boolean> {
    const kind = kindOf(window);
    // On a Mac the check fails when the window does not say it.
    const isSureOf = (probe: import("./appClient.ts").WindowProbe | undefined) =>
      probe?.documentKnown === true ||
      (this.desk.platform === "darwin" && this.desk.windowState !== undefined);
    if (this.desk.platform !== "linux" && kind === "letters") {
      if (this.desk.windowState) {
        signal?.throwIfAborted();
        const probe = await this.desk
          .windowState({ pid: window.pid, windowId: window.windowId }, signal)
          .catch((error: unknown) => {
            if (signal?.aborted || isAbortError(error)) throw error;
            return undefined;
          });
        signal?.throwIfAborted();
        checkProbePrivacy(window, probe);
        await ensureDocumentMetadata(this.desk, window, probe, signal);
        return isSureOf(probe);
      }
      return false;
    }
    let initialProbe: import("./appClient.ts").WindowProbe | undefined;
    let didProbe = false;
    if (
      this.desk.platform !== "linux" &&
      (fast || structured) &&
      kind === "other" &&
      this.desk.windowState
    ) {
      didProbe = true;
      signal?.throwIfAborted();
      const probe = await this.desk
        .windowState(
          {
            pid: window.pid,
            windowId: window.windowId,
            ...(structured && !fast ? { inspect: true } : {}),
            ...(structured &&
            (window.appId === "org.libreoffice.script" || /soffice|libreoffice/i.test(window.appId))
              ? { skipTableCells: true }
              : {}),
          },
          signal,
        )
        .catch((error: unknown) => {
          if (signal?.aborted || isAbortError(error)) throw error;
          return undefined;
        });
      signal?.throwIfAborted();
      // Always act on any private metadata or elements the live probe observed, even when falling back.
      checkProbePrivacy(window, probe);
      if (
        probe &&
        probe.documentKnown === true &&
        (probe.blank || (structured && probe.complete === true))
      ) {
        return true;
      }
      initialProbe = probe;
    }
    await this.checkWindow(window, {
      ...(signal ? { signal } : {}),
      initialProbe,
      alreadyProbed: didProbe,
    });
    return isSureOf(initialProbe);
  }

  /** Reads a window with Vixi's status on it. */
  async look(run: Run, window: AppWindow, look: Look): Promise<Reading> {
    const { words, pointer } = this.desk;
    const label = look.screenshot ? words.viewing : words.reading;
    const done = pointer.look(run, window.windowId, label);
    try {
      return await this.read(run, window, look);
    } finally {
      done();
    }
  }

  async read(run: Run, window: AppWindow, look: Look): Promise<Reading> {
    const memory = this.desk.memory(run);
    // An app whose outline is already known to be blank (e.g. Blender, Krita) needs a picture anyway: ask for it in one call.
    const optimisticShot = look.screenshot === undefined && memory.isBlankWindow(window);
    const withShot = look.screenshot === true || optimisticShot;
    const state = await this.state(
      run,
      window,
      withShot ? this.pictureArgs(look) : {},
      optimisticShot,
    );
    const seen = memory.record(window, state);
    const { before, after } = seen;
    if (before && !isBlank(before) && isBlank(after)) {
      return { text: `window ${window.windowId} is empty now`, changed: true, emptied: true };
    }
    const wanted = look.screenshot ?? isBlank(after);
    const shot = wanted
      ? await this.picture(run, window, look, withShot ? state : undefined)
      : undefined;
    const picture = shot && "image" in shot ? shot : undefined;
    const missingPicture = shot && "missing" in shot ? shot.missing : undefined;
    const written = this.written(run, window, look, seen, picture?.isNew === true, missingPicture);
    const same = picture !== undefined && !picture.isNew && look.screenshot !== true;
    const baseText = same ? `${written.text}\nit looks the same as before` : written.text;
    const bridge = await observeBridgeSupplement(
      window,
      memory.shot(window.windowId, window.bounds),
      run.signal,
    );
    const text = bridge ? `${baseText}\n\n${bridge}` : baseText;
    return {
      text,
      ...(picture && !same ? { image: picture.image } : {}),
      changed: written.changed || picture?.isNew === true || bridge !== undefined,
    };
  }

  /** Reads a window again so that its refs are good for the driver's next step. */
  async refresh(run: Run, window: AppWindow): Promise<Outline> {
    const state = await this.state(run, window, {});
    const memory = this.desk.memory(run);
    return memory.record(window, state, false).after;
  }

  /** Whether two looks at a window show the same. */
  async fingerprint(run: Run, window: AppWindow): Promise<string | undefined> {
    const { image } = await this.desk.drive(run, "get_window_state", {
      ...windowArgs(window),
      include_accessibility_tree: false,
      display_only: true,
    });
    return image ? frameHash(image.data) : undefined;
  }

  private written(
    run: Run,
    window: AppWindow,
    look: Look,
    seen: Recorded,
    isNewPicture: boolean,
    missingPicture?: string,
  ) {
    const { windowId, bounds, name } = window;
    const { before, after, pairs } = seen;
    const shot = this.desk.memory(run).shot(windowId, bounds);
    const scale = shot &&
      bounds && { x: shot.width / bounds.width, y: shot.height / bounds.height };
    const writing = { maxChars: look.maxChars ?? MAX_CHARS, scale };
    const title = JSON.stringify(after.title || window.title);
    const header = `window ${windowId} ${title} (${name})`;
    const changes = before && writeChanges(before, after, pairs, writing);
    const isRenamed = before !== undefined && before.title !== after.title;
    const changed = !before || changes !== undefined || isRenamed;
    const missingNote = missingPicture ? `\nno picture was returned (${missingPicture})` : "";
    if (look.changes && before) {
      if (!changes) {
        // A drawing or a chart may well have changed.
        const none = look.screenshot ? "no changes" : "no changes in its text";
        const news = isNewPicture ? "see the picture" : isRenamed ? "only its title" : none;
        return { text: `${header}: ${news}${missingNote}`, changed };
      }
      if (changes.length < write(after, writing).length * MOSTLY_NEW) {
        return { text: `${header}, changes:\n${changes}${missingNote}`, changed };
      }
    }
    const text = isBlank(after)
      ? missingPicture
        ? `the app does not say what is in this window, and no picture was returned (${missingPicture})`
        : look.screenshot === false
          ? "the app does not say what is in this window (screenshot disabled; call again without screenshot: false)"
          : "the app does not say what is in this window: use the picture"
      : `${write(after, writing, look.query)}${missingNote}`;
    return { text: `${header}\n${text}`, changed };
  }

  private pictureArgs({ highRes }: Look): Args {
    const args = { include_screenshot: true, max_image_dimension: highRes ? 0 : 1280 };
    // Linux and Windows cua-driver binaries return PNG and reject screenshot_format / screenshot_quality.
    if (this.desk.platform !== "darwin") return args;
    return highRes
      ? { ...args, screenshot_format: "png" }
      : { ...args, screenshot_format: "jpeg", screenshot_quality: 75 };
  }

  private async picture(run: Run, window: AppWindow, look: Look, state?: DriverResult) {
    const { desk } = this;
    const result = state ?? (await this.state(run, window, this.pictureArgs(look)));
    const { image } = result;
    if (image) {
      const hash = frameHash(image.data);
      const size = imageSize(image.data);
      const isNew = desk.memory(run).recordShot(window.windowId, size, hash, window.bounds);
      return { image, isNew };
    }
    const error = result.data.screenshot_error as
      { reason?: string; code?: string; message?: string } | undefined;
    if (error?.reason?.includes("direct_capture_consent_required")) {
      throw new Refused({
        status: "setup_required",
        device: desk.consent.device,
        missing: ["screen_recording"],
        actions: setupActions(desk.platform, ["screen_recording"]),
      });
    }
    const detail = [error?.message, error?.reason, error?.code]
      .find((part) => typeof part === "string" && part.trim().length > 0)
      ?.trim();
    return { missing: detail ?? "window may be hidden, minimized, or off-screen" };
  }

  private async state(
    run: Run,
    window: AppWindow,
    more: Args,
    allowUnprovenShotIfStructured = false,
  ): Promise<DriverState> {
    const { drivers, windows } = this.desk;
    const ask = async () => {
      this.checkTarget(window);
      const { generation } = drivers;
      const metaPromise = this.desk.windowState
        ? this.desk
            .windowState({ pid: window.pid, windowId: window.windowId }, run.signal)
            .catch((error: unknown) => {
              if (run.signal.aborted || isAbortError(error)) throw error;
              return undefined;
            })
        : Promise.resolve(undefined);
      const [state, probe] = await Promise.all([
        this.desk.drive(run, "get_window_state", {
          ...windowArgs(window),
          ...TREE,
          include_screenshot: false,
          ...more,
        }),
        metaPromise,
      ]);
      run.signal.throwIfAborted();
      return { ...state, generation, probe };
    };
    let state = await ask();
    if (isCutOff(state)) {
      // An app that is only just starting says the same.
      await pause(400, run.signal);
      state = await ask();
      const repairs = this.repairs.get(window.pid) ?? 0;
      if (isCutOff(state) && repairs < REPAIRS) {
        for (const pid of this.repairs.keys()) {
          if (windows.ofApp({ pid }).length === 0) this.repairs.delete(pid);
        }
        this.repairs.set(window.pid, repairs + 1);
        await orStopped(drivers.restart(state.generation), run.signal);
        state = await ask();
      }
    } else {
      this.repairs.delete(window.pid);
    }
    await checkReadable(
      this.desk,
      window,
      state,
      run.signal,
      allowUnprovenShotIfStructured,
      state.probe,
    );
    this.desk.checkStillOpen(window);
    return state;
  }
}

function checkProbePrivacy(
  window: AppWindow,
  probe: import("./appClient.ts").WindowProbe | undefined,
): void {
  if (!probe) return;
  refusePrivate(window, privateInTitle(window, probe.cgTitle ?? ""));
  refusePrivate(window, privateInTitle(window, probe.axTitle ?? ""));
  if (probe.parentDocument) {
    refusePrivate(window, privateIn(window, { document: probe.parentDocument }));
  }
  refusePrivate(
    window,
    privateIn(window, {
      window_title: probe.axTitle ?? probe.cgTitle ?? "",
      ...(probe.document ? { document: probe.document } : {}),
      elements: probe.elements ?? [],
    }),
  );
}

async function ensureDocumentMetadata(
  desk: Desk,
  window: AppWindow,
  probe: import("./appClient.ts").WindowProbe | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (desk.platform !== "darwin" || !desk.windowState) return;
  if (probe?.documentKnown === true) return;
  signal?.throwIfAborted();
  const retry = await desk
    .windowState({ pid: window.pid, windowId: window.windowId }, signal)
    .catch((error: unknown) => {
      if (signal?.aborted || isAbortError(error)) throw error;
      return undefined;
    });
  signal?.throwIfAborted();
  checkProbePrivacy(window, retry);
  if (retry?.documentKnown === true) return;
  throw new Refused(
    fail("driver_error", `Cannot verify window ${window.windowId} document for private files.`),
  );
}

export async function checkReadable(
  desk: Desk,
  window: AppWindow,
  state: DriverResult,
  signal?: AbortSignal,
  allowUnprovenShotIfStructured = false,
  probe?: import("./appClient.ts").WindowProbe,
  skipMetaRetry = false,
): Promise<void> {
  signal?.throwIfAborted();
  const onlyUnprovenShot =
    allowUnprovenShotIfStructured &&
    !state.isError &&
    state.data.status !== "refused" &&
    state.data.degraded !== true &&
    isUnprovenShot(state) &&
    !isBlank(outlineOf(state.data, window.bounds));
  if (!onlyUnprovenShot && (state.isError || isUnread(state) || state.data.status === "refused")) {
    if (isGone(state)) throw new WindowGone(window);
    throw new Refused(
      fail("driver_error", `Cannot check window ${window.windowId} for private files.`),
    );
  }
  if (desk.platform === "linux") await requireWindowTree(window, state.data, signal);
  checkProbePrivacy(window, probe);
  const driverDocument =
    typeof state.data.document === "string" && state.data.document.trim().length > 0
      ? state.data.document
      : undefined;
  refusePrivate(
    window,
    privateIn(window, {
      ...state.data,
      ...(probe?.document && !driverDocument ? { document: probe.document } : {}),
    }),
  );
  // Always require native macOS document metadata verification (including attached sheets' parent AXDocument),
  // even if the driver supplied a document string.
  if (skipMetaRetry) {
    if (desk.platform === "darwin" && desk.windowState && probe?.documentKnown !== true) {
      throw new Refused(
        fail("driver_error", `Cannot verify window ${window.windowId} document for private files.`),
      );
    }
  } else {
    await ensureDocumentMetadata(desk, window, probe, signal);
  }
}
