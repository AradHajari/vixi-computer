import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AppClient } from "../src/appClient.ts";
import { drawPath } from "../src/pen.ts";
import { tempDir } from "./helpers.ts";

const servers: NodeNet.Server[] = [];
let pipeSeq = 0;
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** The app at the other end of a socket, which does as `serve` says. */
async function app(serve: (socket: NodeNet.Socket, job: unknown) => void): Promise<AppClient> {
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vixi-app-${process.pid}-${++pipeSeq}`
      : NodePath.join(tempDir(), "app.sock");
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (line) => serve(socket, JSON.parse(String(line))));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return new AppClient(path);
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

describe("what is on the screen", () => {
  it("is told by the app, and nothing is made up when that cannot say", async () => {
    const apps = [{ id: "com.apple.SecurityAgent", name: "SecurityAgent" }];
    const knows = await app((socket) => socket.end(`${JSON.stringify({ apps })}\n`));
    expect(await knows.screen()).toEqual([
      { appId: "com.apple.SecurityAgent", name: "SecurityAgent" },
    ]);
    const silent = await app((socket) => socket.end("{}\n"));
    await expect(silent.screen()).rejects.toThrow("does not say");
  });
});

describe("the path of a stroke", () => {
  const corner = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
  ];

  it("goes through every given point, straight or smooth", () => {
    for (const smooth of [false, true]) {
      const path = drawPath(corner, smooth);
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

  it("has no more points than one message can hold", () => {
    expect(drawPath([corner[0]!, { x: 40_000, y: 0 }]).length).toBeLessThanOrEqual(2001);
  });

  it("makes a circle of a few points round", () => {
    const circle = Array.from({ length: 9 }, (_, i) => ({
      x: 40 * Math.cos((i * Math.PI) / 4),
      y: 40 * Math.sin((i * Math.PI) / 4),
    }));
    for (const { x, y } of drawPath(circle, true))
      expect(Math.abs(Math.hypot(x, y) - 40)).toBeLessThan(1.5);
  });

  it("copes with points that are all the same", () => {
    expect(drawPath([corner[0]!, corner[0]!])).toEqual([corner[0], corner[0]]);
  });
});

describe("the client of the native app", () => {
  it("sends the job, reports the moves and ends with the answer", async () => {
    let got: unknown;
    const client = await app((socket, sent) => {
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
    const client = await app((socket, sent) => (got.push(sent), socket.write('{"ok":true}\n')));
    const click = { at: { x: 1, y: 2 }, count: 1, isRight: false, modifiers: ["shift"] } as const;
    await client.click(7, click, never);
    const keys = [{ key: "a", modifiers: [] }];
    await client.press(7, { keys, mouse: { x: 3, y: 4 } }, never);
    await client.press(7, { keys }, never);
    expect(got).toEqual([
      { windowId: 7, click: { ...click, at: [1, 2] } },
      { windowId: 7, keys, mouse: [3, 4] },
      { windowId: 7, keys },
    ]);
  });

  it("passes on what went wrong", async () => {
    const client = await app((socket) => socket.write('{"code":"not_found","error":"gone"}\n'));
    await expect(client.draw(job, never, () => {})).rejects.toMatchObject({
      code: "not_found",
      message: "gone",
    });
  });

  it("says what has the keyboard, as far as anybody knows", async () => {
    const answers = [
      '{"password":true}',
      '{"password":false,"here":true,"frame":[10,20,30,40]}',
      "{}",
      "what?",
    ];
    const said = await Promise.all(
      answers.map(async (line) => {
        const client = await app((socket) => socket.write(`${line}\n`));
        return client.focus({ pid: 1, windowId: 7 });
      }),
    );
    const field = { password: false, here: true, at: { x: 25, y: 40 } };
    expect(said).toEqual([{ password: true }, field, {}, {}]);
  });

  it("counts the user as there when nobody says otherwise", async () => {
    const said = async (line: string) => (await app((socket) => socket.write(`${line}\n`))).user();
    expect(await said('{"idleMs":1200,"pid":5,"windowId":7}')).toEqual({
      idleMs: 1200,
      front: { pid: 5, windowId: 7 },
    });
    expect(await said("what?")).toEqual({ idleMs: 0 });
  });

  it("asks which cell is at a point, and takes no answer for none", async () => {
    let got: unknown;
    const said = async (line: string) => {
      const client = await app((socket, sent) => {
        got = sent;
        socket.write(`${line}\n`);
      });
      return client.cellAt({ pid: 5, windowId: 7 }, { x: 10, y: 20 });
    };
    expect(await said('{"cell":"B7"}')).toBe("B7");
    expect(got).toEqual({ cell: { pid: 5, windowId: 7, at: [10, 20] } });
    expect(await said("{}")).toBeUndefined();
    expect(await said("what?")).toBeUndefined();
  });

  it("keeps an app back for as long as it is asked to, or the native app lives", async () => {
    let got: unknown;
    let leave = () => {};
    let hungUp = () => {};
    const closed = new Promise<void>((resolve) => (hungUp = resolve));
    const client = await app((socket, sent) => {
      got = sent;
      leave = () => socket.destroy();
      socket.on("close", hungUp);
      socket.write('{"ok":true}\n');
    });
    const notes = { appId: "com.apple.Notes", pid: 100 };
    const hold = await client.keepBack(notes);
    expect(got).toEqual({ keepBack: { id: "com.apple.Notes", pid: 100 } });
    expect(hold.isOver).toBe(false);
    await hold.end();
    await closed;
    const other = await client.letForward(true);
    expect(got).toEqual({ letForward: { holdsKeys: true } });
    leave();
    await other.end();
    expect(other.isOver).toBe(true);
  });

  it("leaves non-strict keepBack open on a slow ack, while strict letForward rejects and closes", async () => {
    let serverClosed = false;
    const slowClient = await app((socket) => {
      socket.on("close", () => {
        serverClosed = true;
      });
      // Intentionally do not write an immediate ack.
    });
    const hold = await slowClient.keepBack({ appId: "com.apple.Notes", pid: 100 });
    expect(hold.isOver).toBe(false);
    expect(serverClosed).toBe(false);
    await hold.end();

    let strictClosed = false;
    const strictFailClient = await app((socket) => {
      socket.on("close", () => {
        strictClosed = true;
      });
      socket.write('{"ok":false,"error":"cannot hold"}\n');
    });
    await expect(strictFailClient.letForward(true)).rejects.toThrow(/cannot hold/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(strictClosed).toBe(true);
  });

  it("hangs up when stopped, which lifts the pen", async () => {
    const stop = new AbortController();
    let hungUp = () => {};
    const closed = new Promise<void>((resolve) => (hungUp = resolve));
    const client = await app((socket) => {
      socket.on("close", hungUp);
      stop.abort();
    });
    await expect(client.draw(job, stop.signal, () => {})).rejects.toMatchObject({
      code: "stopped",
    });
    await closed;
  });

  it("fails when there is no pen, or it goes away", async () => {
    const nobody = new AppClient(NodePath.join(tempDir(), "none.sock"));
    await expect(nobody.draw(job, never, () => {})).rejects.toMatchObject({ code: "unavailable" });
    const leaves = await app((socket) => socket.destroy());
    await expect(leaves.draw(job, never, () => {})).rejects.toMatchObject({ code: "unavailable" });
  });
});
