// What the engine remembers of each window it has shown an agent: the outline with its refs, and the screenshot the agent's
// pixels refer to. It turns a step's arguments into the thing they mean and into a point in the window, which is where the
// cursor goes.
import {
  ADDRESS,
  adopt,
  contains,
  everyNode,
  isBlank,
  isReadOnly,
  outlineOf,
  pairsOf,
  plainRole,
  type Node,
  type Outline,
  type Rect,
  type Size,
} from "./outline.ts";
import type { WindowPoint } from "./overlay.ts";

type Json = Readonly<Record<string, unknown>>;

interface Shot extends Size {
  /** The size of the window when it was taken: after a resize its pixels mean nothing. */
  readonly of: Size;
  /** Tells one picture from another. */
  readonly hash: string;
}

interface Seen {
  /** The app the window is of: window ids are used again. */
  readonly pid: number;
  outline?: Outline;
  /** The outline the agent was given last. Vixi reads for itself in between. */
  told?: Outline;
  refs: Map<string, Node>;
  /** The last read, and the run of the driver that made it. The driver no longer knows the rows of any read before it. */
  snapshot?: { readonly id: string; readonly generation: number };
  shot?: Shot;
  /** Where the last click or typing went: text typed next probably goes to the same place. */
  focus?: WindowPoint | undefined;
  /** Where the mouse was last: an app that draws its window itself often sends keys to what is there. */
  mouse?: WindowPoint;
}

interface Place {
  readonly windowId: number;
  readonly pid: number;
  readonly bounds?: Rect;
}

export interface Recorded {
  /** What the agent knows. */
  readonly before: Outline | undefined;
  readonly after: Outline;
  readonly pairs: ReadonlyMap<Node, Node>;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export class WindowMemory {
  private readonly windows = new Map<number, Seen>();
  private refs = 0;

  /**
   * Remembers a `get_window_state` result, which the agent is told or not. Only a read with a screenshot says where the
   * window is, so `bounds` does too.
   */
  record(
    { windowId, pid, bounds }: Place,
    { data: state, generation }: { readonly data: Json; readonly generation: number },
    told = true,
  ): Recorded {
    const known = this.windows.get(windowId);
    const seen: Seen = known?.pid === pid ? known : { pid, refs: new Map() };
    this.windows.set(windowId, seen);
    const before = seen.told;
    const after = outlineOf(state, bounds);
    const pairs = pairsOf(before, after);
    const since = before === seen.outline ? pairs : pairsOf(seen.outline, after);
    adopt(after, [since, pairs], () => `e${++this.refs}`);
    seen.outline = after;
    if (told) seen.told = after;
    seen.refs = new Map([...everyNode(after.nodes)].flatMap((n) => (n.ref ? [[n.ref, n]] : [])));
    const id = state.snapshot_id;
    if (typeof id === "string") seen.snapshot = { id, generation };
    else delete seen.snapshot;
    return { before, after, pairs };
  }

  /** Whether this exact window (same pid) was last observed with a blank accessibility outline. */
  isBlankWindow({ windowId, pid }: Place): boolean {
    const seen = this.windows.get(windowId);
    return (
      seen !== undefined && seen.pid === pid && seen.outline !== undefined && isBlank(seen.outline)
    );
  }

  /** Remembers the picture an agent was given. Returns whether it is another one than the last. */
  recordShot(windowId: number, size: Size, hash: string, bounds: Size | undefined): boolean {
    const seen = this.windows.get(windowId);
    if (!seen) return true;
    const isNew = seen.shot?.hash !== hash;
    if (size.width > 0 && size.height > 0 && bounds) {
      seen.shot = { ...size, hash, of: { width: bounds.width, height: bounds.height } };
    } else {
      delete seen.shot;
    }
    return isNew;
  }

  forgetShot(windowId: number): void {
    delete this.windows.get(windowId)?.shot;
  }

  /** The size of the last screenshot the agent was given, as long as the window still has the size it had then. */
  shot(windowId: number, bounds: Size | undefined): Size | undefined {
    const shot = this.windows.get(windowId)?.shot;
    if (!shot || !bounds) return undefined;
    return shot.of.width === bounds.width && shot.of.height === bounds.height ? shot : undefined;
  }

  /** The things a step may mean: the one with its ref, or those with its name, exact matches before others. */
  find(windowId: number, { ref, name, role }: Json): Node[] {
    const seen = this.windows.get(windowId);
    if (!seen) return [];
    if (typeof ref === "string") {
      const node = seen.refs.get(ref);
      return node ? [node] : [];
    }
    const wanted = typeof name === "string" ? name.toLowerCase() : "";
    const kind = typeof role === "string" ? plainRole(role) : "";
    if (!wanted && !kind) return [];
    // An entry of a sidebar may be a text without a label. A part of a longer text is no name for it.
    const isText = ({ role, label, value }: Node) =>
      role === "text" && !label && value?.trim().toLowerCase() === wanted;
    const fits = [...seen.refs.values()].filter(
      (node) =>
        (!kind || node.role === kind) &&
        (node.label.toLowerCase().includes(wanted) || isText(node)),
    );
    const exact = wanted
      ? fits.filter((node) => node.label.toLowerCase() === wanted || isText(node))
      : [];
    // "B" is no short name for every cell of column B.
    const all = exact.length > 0 ? exact : fits.filter((node) => !node.cell);
    // The text beside a field has the same name, and is not what anybody means.
    const usable = all.filter((node) => !isReadOnly(node));
    return usable.length > 0 ? usable : all;
  }

  /** Where a spreadsheet says which cell is selected, and takes the address of another one. */
  nameBox(windowId: number): Node | undefined {
    const nodes = [...(this.windows.get(windowId)?.refs.values() ?? [])];
    const hasSheet =
      nodes.some((n) => n.cell) || nodes.some((n) => /name box|formula/i.test(n.label));
    const isAddress = (value = "") => value.split(":").every((part) => ADDRESS.test(part));
    return nodes.find(
      ({ role, value }) =>
        (role === "combobox" || (hasSheet && (role === "textfield" || role === "edit"))) &&
        isAddress(value),
    );
  }

  /** Whether the driver still knows the rows of the last read. One that was started again does not. */
  isCurrent(windowId: number, generation: number): boolean {
    return this.windows.get(windowId)?.snapshot?.generation === generation;
  }

  /** What the driver calls a node of the last read, or the part of it that takes the keyboard. */
  token(windowId: number, node: Node, forKeys = false): string | undefined {
    const row = (forKeys ? node.field : undefined) ?? node.row;
    const snapshot = this.windows.get(windowId)?.snapshot;
    return snapshot === undefined || row === undefined ? undefined : `${snapshot.id}:${row}`;
  }

  /** The window something with this ref is in. A cell's address says nothing about its window. */
  windowOf(ref: string): number | undefined {
    if (ADDRESS.test(ref)) return undefined;
    return [...this.windows].find(([, seen]) => seen.refs.has(ref))?.[0];
  }

  /**
   * Whether what a step names is a password field. Undefined when it is not among those last read. Of things with the same
   * name one password field is enough: the driver may choose another than the first.
   */
  isPassword(windowId: number, args: Json): boolean | undefined {
    const named = this.find(windowId, args);
    return named.length > 0 ? named.some(({ password }) => password === true) : undefined;
  }

  /** Whether there was a password field in the last read. */
  hasPassword(windowId: number): boolean {
    return [...(this.windows.get(windowId)?.refs.values() ?? [])].some(({ password }) => password);
  }

  /** The last read of a window. */
  outline(windowId: number): Outline | undefined {
    return this.windows.get(windowId)?.outline;
  }

  /** Whether a point is in what the last read said is a password field. */
  isPasswordAt(windowId: number, at: WindowPoint | undefined): boolean {
    if (!at) return false;
    return [...(this.windows.get(windowId)?.refs.values() ?? [])].some(
      ({ password, frame }) => password && frame !== undefined && contains(frame, at),
    );
  }

  /** A pixel of the last screenshot as a point in the window. */
  toPoint(windowId: number, x: unknown, y: unknown, bounds?: Rect): WindowPoint | undefined {
    const shot = this.shot(windowId, bounds);
    if (!shot || !bounds || !finite(x) || !finite(y)) return undefined;
    return { x: (x * bounds.width) / shot.width, y: (y * bounds.height) / shot.height };
  }

  /** Where the agent's mouse was last. */
  mouse(windowId: number): WindowPoint | undefined {
    return this.windows.get(windowId)?.mouse;
  }

  /**
   * Where a step acts, and where it ends if it is a drag. For typing that names no place, `last` is where the last click or
   * typing went, and in a window that says nothing about itself where the mouse was.
   */
  target(
    windowId: number,
    tool: string,
    args: Json,
    bounds: Rect | undefined,
  ): { at?: WindowPoint; to?: WindowPoint; last?: WindowPoint } {
    const middle = (node: Node | undefined) =>
      node?.frame && {
        x: clamp(node.frame.x + node.frame.width / 2, bounds?.width),
        y: clamp(node.frame.y + node.frame.height / 2, bounds?.height),
      };
    const at =
      this.toPoint(windowId, args.x, args.y, bounds) ?? middle(this.find(windowId, args)[0]);
    const to = this.toPoint(windowId, args.to_x, args.to_y, bounds);
    const seen = this.windows.get(windowId);
    const typing = tool === "type" || tool === "set_value";
    const mouse = seen?.outline && isBlank(seen.outline) ? seen.mouse : undefined;
    const last = at ? undefined : ((typing ? seen?.focus : undefined) ?? mouse);
    // Keys, menus and scrolling may move the focus, and so does a tab or line break in some text.
    const rawText = tool === "set_value" ? args.value : args.text;
    const stays = typing ? !/[\t\n]/.test(String(rawText ?? "")) : tool.includes("click");
    if (seen) {
      seen.focus = stays ? (at ?? last) : undefined;
      if (to ?? at) seen.mouse = (to ?? at)!;
    }
    return { ...(at ? { at } : {}), ...(to ? { to } : {}), ...(last ? { last } : {}) };
  }

  /** Forgets every window but some. */
  keep(isOpen: (window: { windowId: number; pid: number }) => boolean): void {
    for (const [windowId, { pid }] of this.windows) {
      if (!isOpen({ windowId, pid })) this.windows.delete(windowId);
    }
  }
}

const clamp = (value: number, most = Infinity) => Math.min(Math.max(value, 0), most);

/** Width and height of a base64 PNG or JPEG, read from its header (handles large ICC/EXIF profiles). */
export function imageSize(base64: string): Size {
  const probe = Buffer.from(base64.slice(0, 65_536), "base64");
  if (probe.length >= 24 && probe.toString("latin1", 1, 4) === "PNG") {
    return { width: probe.readUInt32BE(16), height: probe.readUInt32BE(20) };
  }
  const readJpeg = (bytes: Buffer): Size | undefined => {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
    let at = 2;
    while (at + 1 < bytes.length) {
      while (at < bytes.length && bytes[at] === 0xff) at++;
      if (at >= bytes.length) break;
      const marker = bytes[at++]!;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
      if (at + 1 >= bytes.length) break;
      const len = bytes.readUInt16BE(at);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (at + 7 <= bytes.length) {
          return { height: bytes.readUInt16BE(at + 3), width: bytes.readUInt16BE(at + 5) };
        }
        return undefined;
      }
      if (at + len > bytes.length) break;
      at += len;
    }
    return undefined;
  };
  return (
    readJpeg(probe) ??
    (base64.length > 65_536 ? readJpeg(Buffer.from(base64, "base64")) : undefined) ?? {
      width: 0,
      height: 0,
    }
  );
}
