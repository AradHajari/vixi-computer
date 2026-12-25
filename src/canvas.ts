// The draw step: the pen moves along paths given in pixels of the last screenshot, with the cursor on it.
import { num, type Args, type Desk, type Run } from "./desk.ts";
import type { Failure } from "./driver/results.ts";
import type { WindowPoint } from "./overlay.ts";
import { PenError, drawPath } from "./pen.ts";
import { orStopped, pause } from "./presence.ts";
import type { Reader } from "./reader.ts";
import { strokesOf } from "./tools.ts";
import type { AppWindow } from "./windows.ts";

export class Canvas {
  private readonly desk: Desk;
  private readonly reader: Reader;

  constructor(desk: Desk, reader: Reader) {
    this.desk = desk;
    this.reader = reader;
  }

  async draw(run: Run, window: AppWindow, args: Args): Promise<Failure | undefined> {
    const { desk, reader } = this;
    const { pen, pointer } = desk;
    if (!pen) return { code: "invalid", message: "draw needs macOS: use drag steps instead" };
    const { windowId, bounds } = window;
    const shot = desk.memory(run).shot(windowId, bounds);
    if (!shot || !bounds) {
      return { code: "stale_observation", message: "read the window with a screenshot first" };
    }
    const strokes = strokesOf(args);
    const outside = strokes.flat().find((p) => p.x > shot.width || p.y > shot.height);
    if (outside) {
      const message = `(${outside.x}, ${outside.y}) is outside the ${shot.width}×${shot.height} screenshot`;
      return { code: "invalid", message };
    }
    const ms = num(args.duration_ms);
    const within = (value: number, most: number) => Math.min(Math.max(value, 0), most - 1);
    const paths = strokes.map((stroke) =>
      drawPath(stroke, args.smooth === true).map((p) => ({
        x: within((p.x * bounds.width) / shot.width, bounds.width),
        y: within((p.y * bounds.height) / shot.height, bounds.height),
      })),
    );
    const before = await reader.fingerprint(run, window);
    const drawing = { action: "drag", label: desk.words.drawing } as const;
    await desk.show(run, window, { ...drawing, at: paths[0]![0]! });
    const moved = (at: WindowPoint) => pointer.follow(windowId, { ...drawing, at, live: true });
    const draw = () => pen.draw({ windowId, strokes: paths, ms }, run.signal, moved);
    try {
      await orStopped(desk.drivers.during(draw), run.signal);
    } catch (error) {
      if (error instanceof PenError) return { code: "", message: error.message };
      throw error;
    } finally {
      desk.bump(windowId);
    }
    // The window looks active while the pen is on it, which must not pass for ink; and some apps paint late.
    for (const settle of [100, 300]) {
      if (before === undefined) return undefined;
      await pause(settle, run.signal);
      if (before !== (await reader.fingerprint(run, window))) return undefined;
    }
    return {
      code: "no_visible_change",
      message:
        "the window looks the same as before: check the selected tool and where the canvas is. Some apps do not repaint a canvas that other windows cover: computer_app focus shows it",
    };
  }
}
