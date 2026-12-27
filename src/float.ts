// The floating window: what an agent works in, small and on top of everything, for when the user can see neither its chat nor
// the real window. Each MCP server says four times a second what its agent is in, as long as there is work, and sends pictures
// when asked for them. Whether the window shows, and whose work, is for the overlay to say: it knows what is on the screen.
import { randomUUID } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Overlay } from "./overlay.ts";
import { computerHome, ensurePrivateDir } from "./paths.ts";
import type { Glance, Picture, PreviewSession } from "./preview/session.ts";
import type { AppWindow } from "./windows.ts";

/** What a session has to show at the moment. */
export interface FloatState extends Glance {
  readonly threadId: string;
  /** The MCP server's process: the app with the chat is one of its parents. */
  readonly from: number;
  /** A new picture of the view, once `wants` has been answered. */
  readonly picture?: Picture;
}

export interface FloatAnswer {
  /** The window is this session's: it needs pictures. */
  readonly wants: boolean;
  /** The user has clicked on the picture, to have the real one. */
  readonly isOpened?: true;
}

const TICK_MS = 250;
const NO: FloatAnswer = { wants: false };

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
  /** The card of each session whose window the user has closed: it stays away until the next one. */
  private readonly closed = new Map<string, number>();
  private readonly cards = new Map<string, number>();
  private readonly opened = new Set<string>();

  constructor(overlay: Overlay, windowOf: Floats["windowOf"]) {
    this.overlay = overlay;
    this.windowOf = windowOf;
    overlay.onEvent((event) => {
      if (event.event !== "float_button") return;
      const { chat, action } = event;
      if (action === "open") this.opened.add(chat);
      else this.closed.set(chat, this.cards.get(chat) ?? 0);
      if (action === "off") setFloat(false);
    });
  }

  async say({ threadId, card, isOver, view, picture, ...about }: FloatState): Promise<FloatAnswer> {
    this.cards.set(threadId, card);
    if (isOver) this.end(threadId);
    const isOpened = this.opened.delete(threadId);
    const isShown = view && this.closed.get(threadId) !== card && !isFloatOff();
    if (!isShown) this.overlay.float(threadId);
    const { pid, windowId } = (view && this.windowOf(threadId, view.id)) ?? {};
    const wants =
      !!isShown &&
      (await this.overlay.float(threadId, {
        ...about,
        ...view,
        view: view.id,
        pid,
        windowId,
        picture,
      }));
    return isOpened ? { wants, isOpened } : { wants };
  }

  end(threadId: string): void {
    if (this.cards.delete(threadId)) this.overlay.float(threadId);
    this.closed.delete(threadId);
    this.opened.delete(threadId);
  }
}

/** The MCP server's side. Call what it returns whenever the agent starts something. */
export function floatFor(
  session: PreviewSession,
  say: (state: Glance & { picture?: Picture }) => Promise<FloatAnswer>,
): () => void {
  const viewer = randomUUID();
  let isRunning = false;
  const run = async () => {
    let { wants } = NO;
    /** The view the window is about, and what it has of that. */
    let has: { readonly view?: string | undefined; version?: string; seen?: string | undefined } =
      {};
    let looking: Promise<void> | undefined;
    let picture: Picture | undefined;
    for (;;) {
      const now = await session.glance();
      const view = wants ? now.view : undefined;
      if (view?.id !== has.view) {
        [has, picture] = [{ view: view?.id }, undefined];
        if (looking) void session.look({ viewer, left: "hidden" });
        looking = undefined;
      }
      if (view) {
        const mine = has;
        const { version, seen } = has;
        looking ??= session.look({ viewer, view: view.id, version, seen }).then((answer) => {
          if (mine !== has) return;
          looking = undefined;
          ({ version: mine.version, seen: mine.seen, picture } = answer);
        });
        await Promise.race([looking, sleep(TICK_MS)]);
      }
      const answer = await say({ ...now, ...(picture ? { picture } : {}) }).catch(() => NO);
      if (now.isOver) return;
      picture = undefined;
      if (answer.isOpened && now.view) void session.show(now.view.id).catch(() => undefined);
      ({ wants } = answer);
      if (!wants) await sleep(TICK_MS);
    }
  };
  return () => {
    if (isRunning) return;
    isRunning = true;
    void run()
      .catch(() => undefined)
      .finally(() => (isRunning = false));
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms));
