import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AppPen, drawPath } from "../src/pen.ts";
import { tempDir } from "./helpers.ts";

const servers: NodeNet.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** A pen at the other end of a socket that does as `serve` says. */
async function pen(serve: (socket: NodeNet.Socket, job: unknown) => void): Promise<AppPen> {
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vixi-pen-${process.pid}-${servers.length}`
      : NodePath.join(tempDir(), "pen.sock");
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (line) => serve(socket, JSON.parse(String(line))));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return new AppPen(path);
}

const job = {
  windowId: 7,
  strokes: [
    [
      { x: 1, y: 2 },
      { x: 3, y: 4 },
    ],
  ],
  ms: 100,
};
const never = new AbortController().signal;

describe("the path of a stroke", () => {
  const corner = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
  ];

  it("goes through every given point, straight or smooth", () => {
    for (const smooth of [false, true]) {
      const path = drawPath(corner, { smooth });
      for (const point of corner) expect(path).toContainEqual(point);
      expect(path[0]).toEqual(corner[0]);
      expect(path.at(-1)).toEqual(corner[2]);
    }
  });

  it("is even: no two points are much more than 4 px apart", () => {
    const path = drawPath(corner);
    const gaps = path.slice(1).map((p, i) => Math.hypot(p.x - path[i]!.x, p.y - path[i]!.y));
    expect(Math.max(...gaps)).toBeLessThan(5);
  });

  it("has as many points as fit in its time", () => {
    expect(drawPath([corner[0]!, { x: 4000, y: 0 }], { ms: 100 }).length).toBeLessThanOrEqual(13);
  });

  it("copes with points that are all the same", () => {
    expect(drawPath([corner[0]!, corner[0]!])).toEqual([corner[0], corner[0]]);
  });
});

describe("the pen's client", () => {
  it("sends the job, reports the moves and ends with the answer", async () => {
    let got: unknown;
    const client = await pen((socket, sent) => {
      got = sent;
      socket.write('{"at":[1,2]}\n{"at":[3,');
      socket.write('4]}\n{"ok":true}\n');
    });
    const moves: unknown[] = [];
    await client.draw(job, never, (at) => moves.push(at));
    expect(got).toEqual({ windowId: 7, strokes: [[1, 2, 3, 4]], ms: 100 });
    expect(moves).toEqual([
      { x: 1, y: 2 },
      { x: 3, y: 4 },
    ]);
  });

  it("sends clicks and keys", async () => {
    const got: unknown[] = [];
    const client = await pen((socket, sent) => (got.push(sent), socket.write('{"ok":true}\n')));
    const click = { at: { x: 1, y: 2 }, count: 1, isRight: false, modifiers: ["shift"] } as const;
    await client.click(7, click, never);
    const keys = [{ key: "a", modifiers: [] }];
    await client.press(7, keys, never);
    expect(got).toEqual([
      { windowId: 7, click: { ...click, at: [1, 2] } },
      { windowId: 7, keys },
    ]);
  });

  it("passes on what went wrong", async () => {
    const client = await pen((socket) => socket.write('{"code":"not_found","error":"gone"}\n'));
    await expect(client.draw(job, never, () => {})).rejects.toMatchObject({
      code: "not_found",
      message: "gone",
    });
  });

  it("says what has the keyboard, as far as anybody knows", async () => {
    const answers = [
      '{"password":true}',
      '{"password":false,"frame":[10,20,30,40]}',
      "{}",
      "what?",
    ];
    const said = await Promise.all(
      answers.map(async (line) => {
        const client = await pen((socket) => socket.write(`${line}\n`));
        return client.focus({ pid: 1, windowId: 7 });
      }),
    );
    expect(said).toEqual([{ password: true }, { password: false, at: { x: 25, y: 40 } }, {}, {}]);
  });

  it("hangs up when stopped, which lifts the pen", async () => {
    const stop = new AbortController();
    let hungUp = () => {};
    const closed = new Promise<void>((resolve) => (hungUp = resolve));
    const client = await pen((socket) => {
      socket.on("close", hungUp);
      stop.abort();
    });
    await expect(client.draw(job, stop.signal, () => {})).rejects.toMatchObject({
      code: "stopped",
    });
    await closed;
  });

  it("fails when there is no pen, or it goes away", async () => {
    const nobody = new AppPen(NodePath.join(tempDir(), "none.sock"));
    await expect(nobody.draw(job, never, () => {})).rejects.toMatchObject({ code: "unavailable" });
    const leaves = await pen((socket) => socket.destroy());
    await expect(leaves.draw(job, never, () => {})).rejects.toMatchObject({ code: "unavailable" });
  });
});
