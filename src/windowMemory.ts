// What the engine remembers of each window it has shown an agent: the screenshot the agent's pixels refer to and where
// each element was. It turns a step's arguments into a point in the window, which is where the cursor goes.
import type { Named } from "./labels.ts";
import type { WindowPoint } from "./overlay.ts";
import { isPasswordField, type RawElement } from "./passwords.ts";

type Json = Readonly<Record<string, unknown>>;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

interface Element extends Named {
  /** Centre, in the window's own points. Not every element has a place. */
  readonly at?: WindowPoint;
  /** All of it, if it is a text area: what is typed appears at the insertion point and not in the middle. */
  readonly area?: Rect;
}

interface Memory {
  shot?: Size;
  /** By row: `[N]` in the tree, `<snapshot>:N` in a token. */
  elements: Map<number, Element>;
  /** The last read. The driver no longer knows the tokens of any read before it. */
  snapshot?: string;
  /** Where the last click or typing went: text typed next probably goes to the same place. */
  focus?: WindowPoint | undefined;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function parseRect(raw: unknown): Rect | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Json;
  const width = r.width ?? r.w;
  const height = r.height ?? r.h;
  if (!finite(r.x) || !finite(r.y) || !finite(width) || !finite(height)) return undefined;
  return width > 1 && height > 1 ? { x: r.x, y: r.y, width, height } : undefined;
}

export const contains = ({ x, y, width, height }: Rect, at: WindowPoint) =>
  at.x >= x && at.y >= y && at.x <= x + width && at.y <= y + height;

/** "AXTextField" and "text field" are the same role to an agent. */
const plainRole = (role: string) => role.toLowerCase().replace(/^ax|[\s_-]/g, "");

export class WindowMemory {
  private readonly windows = new Map<number, Memory>();

  /** Remembers a `get_window_state` result. Only a read with a screenshot says where the window is, so `bounds` does too. */
  record(windowId: number, state: Json, bounds?: Rect, shot?: Size): void {
    const memory: Memory = this.windows.get(windowId) ?? { elements: new Map() };
    this.windows.set(windowId, memory);
    if (shot && shot.width > 0 && shot.height > 0) memory.shot = shot;
    if (typeof state.snapshot_id === "string") memory.snapshot = state.snapshot_id;
    // A read of what changed lists only those rows; the others are as they were.
    if (state.since_status !== "diff" && state.since_status !== "no_change") {
      memory.elements = new Map();
    }
    const frame = parseRect(state.window_bounds) ?? bounds;
    for (const raw of (Array.isArray(state.elements) ? state.elements : []) as RawElement[]) {
      if (!finite(raw.element_index)) continue;
      const box = frame && parseRect(raw.frame);
      const inside = (v: number, size: number) => Math.min(Math.max(v, 0), size);
      const role = String(raw.role ?? "");
      // Without a name, a field that holds text is listed by that text, which is no name to show.
      const content = /^text(area|field)$/.test(plainRole(role)) ? raw.value : undefined;
      const label = [raw.label, raw.title, raw.description].find(
        (text) => typeof text === "string" && text.trim() !== "" && text !== content,
      );
      memory.elements.set(raw.element_index, {
        ...(box
          ? {
              at: {
                x: inside(box.x + box.width / 2 - frame.x, frame.width),
                y: inside(box.y + box.height / 2 - frame.y, frame.height),
              },
              ...(plainRole(role) === "textarea"
                ? { area: { ...box, x: box.x - frame.x, y: box.y - frame.y } }
                : {}),
            }
          : {}),
        label: typeof label === "string" ? label : "",
        role,
        password: isPasswordField(raw),
      });
    }
  }

  /** The size of the last screenshot the agent was given of this window. */
  shot(windowId: number): Size | undefined {
    return this.windows.get(windowId)?.shot;
  }

  /** The element a step names, by token or by role and name. */
  element(windowId: number, args: Json): Element | undefined {
    const row = this.rows(windowId, args)[0];
    return row === undefined ? undefined : this.windows.get(windowId)?.elements.get(row);
  }

  /**
   * Whether the element a step names is a password field. Undefined when it is not among those last read. Of elements with
   * the same name one password field is enough: the driver may choose another than the first.
   */
  isPassword(windowId: number, args: Json): boolean | undefined {
    const elements = this.windows.get(windowId)?.elements;
    const named = this.rows(windowId, args).flatMap((row) => elements?.get(row) ?? []);
    return named.length > 0 ? named.some(({ password }) => password === true) : undefined;
  }

  /** Whether a step names an element of an earlier read, or of another window. */
  isOutdated(windowId: number, { element_token: token }: Json): boolean {
    const snapshot = this.windows.get(windowId)?.snapshot;
    return typeof token === "string" && token.split(":")[0] !== snapshot;
  }

  /** The window that the first element token among some steps was read from. */
  windowOf(steps: ReadonlyArray<{ readonly args?: Json }>): number | undefined {
    const token = steps.map((step) => step.args?.element_token).find((t) => typeof t === "string");
    if (typeof token !== "string") return undefined;
    const [snapshot] = token.split(":");
    return [...this.windows].find(([, memory]) => memory.snapshot === snapshot)?.[0];
  }

  /** The rows a step may mean, best first. */
  private rows(windowId: number, args: Json): number[] {
    const memory = this.windows.get(windowId);
    if (!memory) return [];
    if (typeof args.element_token === "string") {
      return this.isOutdated(windowId, args) ? [] : [Number(args.element_token.split(":")[1])];
    }
    const name = typeof args.name === "string" ? args.name.toLowerCase() : "";
    const role = typeof args.role === "string" ? plainRole(args.role) : "";
    if (!name && !role) return [];
    const fits = [...memory.elements].filter(
      ([, e]) => (!role || plainRole(e.role) === role) && e.label.toLowerCase().includes(name),
    );
    const exact = ([, e]: [number, Element]) => Number(e.label.toLowerCase() === name);
    return fits.toSorted((a, b) => exact(b) - exact(a)).map(([row]) => row);
  }

  /** A pixel of the last screenshot as a point in the window. */
  toPoint(windowId: number, pixel: WindowPoint, bounds: Rect | undefined): WindowPoint | undefined {
    const shot = this.shot(windowId);
    if (!shot || !bounds) return undefined;
    return {
      x: (pixel.x * bounds.width) / shot.width,
      y: (pixel.y * bounds.height) / shot.height,
    };
  }

  /**
   * Where a step acts, and where it ends if it is a drag. For typing that names no place, `last` is where the last click or
   * typing went.
   */
  target(
    windowId: number,
    tool: string,
    args: Json,
    bounds: Rect | undefined,
  ): { at?: WindowPoint; to?: WindowPoint; last?: WindowPoint } {
    const pixel = (x: unknown, y: unknown) =>
      finite(x) && finite(y) ? this.toPoint(windowId, { x, y }, bounds) : undefined;
    const at =
      pixel(args.x ?? args.from_x, args.y ?? args.from_y) ?? this.element(windowId, args)?.at;
    const to = pixel(args.to_x, args.to_y);
    const memory = this.windows.get(windowId);
    const typing = tool === "type_text" || tool === "set_value";
    const last = at || !typing ? undefined : memory?.focus;
    // Keys, menus and scrolling may move the focus, and so does a tab or line break in some text.
    const stays = typing ? !/[\t\n]/.test(String(args.text)) : tool.includes("click");
    if (memory) memory.focus = stays ? (at ?? last) : undefined;
    return { ...(at ? { at } : {}), ...(to ? { to } : {}), ...(last ? { last } : {}) };
  }

  forget(windowId?: number): void {
    if (windowId === undefined) this.windows.clear();
    else this.windows.delete(windowId);
  }
}

/** Width and height of a base64 PNG or JPEG, read from its header. */
export function imageSize(base64: string): Size {
  const bytes = Buffer.from(base64.slice(0, 8192), "base64");
  if (bytes.length >= 24 && bytes.toString("latin1", 1, 4) === "PNG") {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  // JPEG: walk the segments to the frame header (SOF0-SOF15, which are not DHT, JPG or DAC).
  let at = 2;
  while (bytes[0] === 0xff && bytes[1] === 0xd8 && at + 9 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return { width: 0, height: 0 };
}
