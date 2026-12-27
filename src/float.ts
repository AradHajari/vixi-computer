// The floating window: what an agent works in, small and on top of everything, for when the user can see neither its chat nor
// the real window. As long as there is work, each MCP server says what its agent is in, and sends pictures when asked for
// them. Whether the window shows, and whose work, is for the overlay to say: it knows what is on the screen.
import { randomUUID } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Overlay } from "./overlay.ts";
import { computerHome, ensurePrivateDir } from "./paths.ts";
import type { Ask, Glance, Picture, PreviewSession } from "./preview/session.ts";
import type { AppWindow } from "./windows.ts";

/** What a session has to show at the moment. */
export interface FloatState extends Glance {
  readonly threadId: string;
  /** The MCP server's process: the app with the chat is one of its parents. */
  readonly from: number;
  /** The chat can show the preview itself. */
  readonly hasCard: boolean;
  /** A new picture of the view, once `wants` has been answered. */
  readonly picture?: Picture;
}

export interface FloatAnswer {
  /** The window is this session's: it needs pictures. */
  readonly wants: boolean;
  /** The view whose picture the user has clicked on, to have the real one. */
  readonly opened?: string;
  /** The user wants no window for this card. There is nothing to say until the agent starts something else. */
  readonly isClosed?: true;
}

/** How often a session says what it has: with a new picture sooner, and while nobody wants one less often. */
const TICK_MS = 250;
const REST_MS = 500;

const switchPath = () => NodePath.join(computerHome(), "no-floating-window");
/** Whether the user has turned it off. */
export const isFloatOff = () => NodeFS.existsSync(switchPath());
export function setFloat(on: boolean): void {
  if (on) return NodeFS.rmSync(switchPath(), { force: true });
  ensurePrivateDir(computerHome());
  NodeFS.writeFileSync(switchPath(), "");
}

/** The daemon's side: passes on what the sessions say, except for those the user has sent away. */
export class Floats {
  private readonly overlay: Overlay;
  private readonly windowOf: (threadId: string, view: string) => AppWindow | undefined;
  /** The card each session is at, and the one whose window the user has closed: it stays away until the next one. */
  private readonly cards = new Map<string, number>();
  private readonly closed = new Map<string, number>();
  private readonly opened = new Map<string, string>();
  /** The sessions the overlay knows of. */
  private readonly told = new Set<string>();

  /** `windowOf`: the window of a view, as long as it may be shown. */
  constructor(overlay: Overlay, windowOf: Floats["windowOf"]) {
    this.overlay = overlay;
    this.windowOf = windowOf;
    overlay.onEvent((event) => {
      if (event.event !== "float_button") return;
      const { chat, view, action } = event;
      if (action === "open") this.opened.set(chat, view);
      else this.closed.set(chat, this.cards.get(chat) ?? 0);
      if (action === "off") setFloat(false);
    });
  }

  async say(state: FloatState): Promise<FloatAnswer> {
    const { threadId, from, card, isOver, isWatched, hasCard, view, picture } = state;
    const opened = this.opened.get(threadId);
    this.opened.delete(threadId);
    this.cards.set(threadId, card);
    const isClosed = isFloatOff() || this.closed.get(threadId) === card;
    const answer = { ...(opened ? { opened } : {}), ...(isClosed ? { isClosed } : {}) };
    const window = view?.kind === "window" ? this.windowOf(threadId, view.id) : undefined;
    // Meanwhile the user may have taken the window.
    const isShown = view && (view.kind === "tab" || window);
    if (isOver || isClosed || !isShown) {
      this.clear(threadId);
      return { wants: false, ...answer };
    }
    const { id, state: _, ...about } = view;
    const { pid, windowId } = window ?? {};
    const message = { ...about, view: id, from, hasCard, isWatched, pid, windowId, picture };
    this.told.add(threadId);
    return { wants: await this.overlay.float(threadId, message), ...answer };
  }

  end(threadId: string): void {
    this.clear(threadId);
    for (const map of [this.cards, this.closed, this.opened]) map.delete(threadId);
  }

  private clear(threadId: string): void {
    if (this.told.delete(threadId)) void this.overlay.float(threadId);
  }
}

/** The MCP server's side. Call what it returns whenever the agent starts something. */
export function floatFor(
  session: PreviewSession,
  say: (state: Glance & { picture?: Picture }) => Promise<FloatAnswer>,
): () => void {
  const viewer = randomUUID();
  let isRunning = false;
  let starts = 0;
  const run = async () => {
    let wants = false;
    let hasSaid = false;
    /** What the window has already. */
    let has: Pick<Ask, "version" | "seen"> = {};
    for (;;) {
      const started = starts;
      // Of the view the agent is in, whichever that is by then.
      const look = wants ? await session.look({ viewer, ...has, ms: TICK_MS }) : undefined;
      const now = await session.glance();
      if (now.isOver && !hasSaid) return;
      const isSame = look !== undefined && look.view === now.view?.id;
      const picture = isSame ? look.picture : undefined;
      const answer = await say({ ...now, ...(picture ? { picture } : {}) });
      hasSaid = true;
      if (answer.opened) void session.show(answer.opened).catch(() => undefined);
      // Unless the agent has started something else just now.
      if ((now.isOver || answer.isClosed) && started === starts) return;
      ({ wants } = answer);
      if (!wants) has = {};
      else if (isSame) has = { version: look.version, seen: look.seen };
      if (!wants) await sleep(REST_MS);
    }
  };
  return () => {
    starts++;
    if (isRunning) return;
    isRunning = true;
    void run()
      // Without a daemon there is no window either, until the next time.
      .catch(() => undefined)
      .finally(() => (isRunning = false));
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms));
