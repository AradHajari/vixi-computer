// The real thing, on a Mac where Vixi Computer Use has its permissions: `vixi-computer mcp` works in a small app of its own
// (fixtures/canvas.swift) and in Calculator, while the user's front app and pointer must not notice.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
const CLI = NodePath.join(ROOT, "dist/cli.mjs");
const HOME = process.env.VIXI_COMPUTER_HOME ?? NodePath.join(NodeOS.homedir(), ".vixi-computer");
const APP = "Vixi Canvas Test";

type Content = Array<{ type: string; text?: string; data?: string }>;
interface Answer {
  readonly status: string;
  readonly foreground?: boolean;
  readonly text: string;
  readonly image?: string;
}

class Agent {
  private readonly child: ChildProcess;
  private readonly waiting = new Map<number, (result: never) => void>();
  private id = 0;

  constructor() {
    this.child = spawn(process.execPath, [CLI, "mcp"], { stdio: ["pipe", "pipe", "inherit"] });
    NodeReadline.createInterface({ input: this.child.stdout! }).on("line", (line) => {
      const message = JSON.parse(line) as { id?: number; result?: never };
      this.waiting.get(message.id ?? 0)?.(message.result!);
    });
  }

  request<T>(method: string, params: object = {}): Promise<T> {
    const id = ++this.id;
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise<T>((resolve) => this.waiting.set(id, resolve));
  }

  async call(name: string, args: object = {}): Promise<Answer> {
    const { content } = await this.request<{ content: Content }>("tools/call", {
      name,
      arguments: args,
    });
    const image = content.find((part) => part.type === "image")?.data;
    const [first = "", second = ""] = content.flatMap((part) => part.text ?? []);
    const said = first.startsWith("{") ? (JSON.parse(first) as Partial<Answer>) : undefined;
    return {
      status: "ok",
      ...said,
      text: said ? second : first,
      ...(image ? { image } : {}),
    };
  }

  close(): void {
    this.child.stdin!.end();
  }
}

const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: "utf8" }).trim();
const front = () => run("lsappinfo", "front");

describe.skipIf(process.platform !== "darwin")("vixi-computer on this Mac", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vixi-computer-e2e-"));
  const logFile = NodePath.join(dir, "events.log");
  const agent = new Agent();
  let canvas: ChildProcess;

  const events = () => NodeFS.readFileSync(logFile, "utf8").trim().split("\n");
  /** What the app got while `work` ran. */
  const during = async (work: () => Promise<unknown>) => {
    const before = events().length;
    await work();
    return events().slice(before);
  };

  beforeAll(async () => {
    const macos = NodePath.join(dir, `${APP}.app/Contents/MacOS`);
    NodeFS.mkdirSync(macos, { recursive: true });
    const binary = NodePath.join(macos, "canvas");
    const plist = NodePath.join(macos, "../Info.plist");
    NodeFS.writeFileSync(plist, "<plist version='1.0'><dict/></plist>");
    for (const [key, value] of [
      ["CFBundleIdentifier", "dev.example.canvas-test"],
      ["CFBundleName", APP],
      ["CFBundleExecutable", "canvas"],
    ]) {
      run("plutil", "-replace", key!, "-string", value!, plist);
    }
    run("swiftc", NodePath.join(import.meta.dirname, "fixtures/canvas.swift"), "-o", binary);
    NodeFS.writeFileSync(logFile, "");
    canvas = spawn(binary, [logFile], { stdio: "ignore" });
    await vi.waitFor(() => expect(events().at(-1)).toBe("ready"), 10_000);
    // This build, started from what a power cut leaves behind: a socket file that nobody answers.
    run(process.execPath, CLI, "stop");
    const socket = JSON.stringify(NodePath.join(HOME, "driver.sock"));
    const listenAndDie = `net.createServer().listen(${socket}, () => process.kill(process.pid, 9))`;
    spawnSync(process.execPath, ["-e", listenAndDie]);
    await agent.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "e2e", version: "1" },
    });
    run("open", "-a", "Finder");
  });

  afterAll(async () => {
    canvas.kill();
    await agent.call("computer_app", { app: "Calculator", action: "quit" });
    agent.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  it("offers its seven tools", async () => {
    const { tools } = await agent.request<{ tools: Array<{ name: string }> }>("tools/list");
    expect(tools.map((tool) => tool.name)).toHaveLength(7);
  });

  // Before any step of the driver's. For 3 seconds after one, the driver takes the keyboard back from a menu of the app's own
  // process, which closes it. The menus this is about are those of the Save dialog's process, which it does not know.
  it("keeps what the user types out of a menu that it has opened", async () => {
    const { text } = await agent.call("computer_list", { app: APP });
    const window_id = Number(/(\d+) .* "Scene"/.exec(text)![1]);
    const press = (...keys: string[]) =>
      agent.call("computer_act", { window_id, steps: keys.map((key) => ({ tool: "press", key })) });
    const got = await during(async () => {
      expect(await press("m")).toMatchObject({ status: "ok" });
      await vi.waitFor(() => expect(events().at(-1)).toBe("typed m"), 3000);
      expect(await press("down", "return")).toMatchObject({ status: "ok" });
      await vi.waitFor(() => expect(events().join()).toContain("chose"), 3000);
    });
    // Had the menu got the user's key, it would have gone to Medium, and one down from there.
    expect(got).toEqual(["key 46 m", "typed m", "chose Small"]);
  });

  it("types and clicks in a window that is not in front, which stays that way", async () => {
    const before = front();
    const seen = await agent.call("computer_observe", { app: APP });
    expect(seen.text).toMatch(/textfield e\d+ "Title"/);
    expect(seen.image).toBeUndefined();
    const got = await during(async () => {
      const outcome = await agent.call("computer_act", {
        app: APP,
        steps: [
          { tool: "click", name: "Title" },
          { tool: "type", text: "Hello, wörld ✓" },
          { tool: "click", name: "Submit" },
        ],
      });
      expect(outcome).toMatchObject({ status: "ok" });
      expect(outcome).not.toHaveProperty("foreground");
      expect(outcome.text).toMatch(/changes:\n~ textfield e\d+ "Title" = "Hello, wörld ✓"\n/);
    });
    expect(got).toEqual(["submit"]);
    expect(front()).toBe(before);
  });

  it("replaces a line that three clicks have selected", async () => {
    const before = front();
    const { image } = await agent.call("computer_observe", { app: APP, screenshot: true });
    const scale = jpegWidth(Buffer.from(image!, "base64")) / 500;
    const outcome = await agent.call("computer_act", {
      app: APP,
      steps: [
        { tool: "set_value", name: "Title", value: "one two three" },
        { tool: "click", x: 30 * scale, y: 53 * scale, count: 3 },
        { tool: "type", text: "four" },
      ],
    });
    expect(outcome).toMatchObject({ status: "ok" });
    expect(outcome.text).toMatch(/textfield e\d+ "Title" = "four"\n/);
    expect(front()).toBe(before);
  });

  it("types in two windows of one app in turn", async () => {
    const before = front();
    const { text } = await agent.call("computer_list", { app: APP });
    const [canvasId, sceneId] = ["Canvas", "Scene"].map((title) =>
      Number(new RegExp(`(\\d+) .* "${title}"`).exec(text)![1]),
    );
    const got = await during(async () => {
      const steps = ["one", "two"].flatMap((value, turn) => [
        { window_id: canvasId, tool: "set_value", name: "Title", value: "" },
        { window_id: canvasId, tool: "click", name: "Title" },
        { window_id: canvasId, tool: "type", text: value },
        { window_id: sceneId, tool: "press", key: turn ? "b" : "a" },
      ]);
      const outcome = await agent.call("computer_act", { steps });
      expect(outcome).toMatchObject({ status: "ok" });
      expect(outcome).not.toHaveProperty("foreground");
      expect(outcome.text).toMatch(/textfield e\d+ "Title" = "two"/);
    });
    expect(got).toEqual(["key 0 a", "key 11 b"]);
    expect(front()).toBe(before);
  });

  it("leaves the keyboard in the user’s window and refuses input to a second window of that app", async () => {
    const { text } = await agent.call("computer_list", { app: APP });
    const [canvasId, sceneId] = ["Canvas", "Scene"].map((title) =>
      Number(new RegExp(`(\\d+) .* "${title}"`).exec(text)![1]),
    );
    const press = { window_id: sceneId, tool: "press", key: "a" };
    try {
      expect(
        await agent.call("computer_app", { app: APP, window_id: canvasId, action: "focus" }),
      ).toMatchObject({ status: "ok" });
      const got = await during(async () => {
        const steps = [{ window_id: canvasId, tool: "click", name: "Title" }, press];
        expect(await agent.call("computer_act", { steps })).toMatchObject({
          status: "error",
          code: "user_active",
          message: expect.stringContaining("step 1 (press)"),
        });
      });
      expect(got).toEqual([]);
      const { here } = await new Promise<{ here: boolean }>((resolve, reject) => {
        const socket = NodeNet.connect(NodePath.join(HOME, "app.sock"));
        socket.once("error", reject);
        socket.once("data", (line) => {
          socket.end();
          resolve(JSON.parse(String(line)));
        });
        socket.write(`${JSON.stringify({ focus: { pid: canvas.pid, windowId: canvasId } })}\n`);
      });
      expect(here).toBe(true);
    } finally {
      run("open", "-a", "Finder");
      await vi.waitFor(() => expect(events().at(-1)).toBe("front Finder"), 3000);
    }
    const resumed = await during(async () => {
      expect(await agent.call("computer_act", { steps: [press] })).toMatchObject({ status: "ok" });
    });
    expect(resumed).toEqual(["key 0 a"]);
  });

  it("sends an app back that puts itself in front", async () => {
    const got = await during(async () => {
      const steps = [{ tool: "click", name: "Front" }];
      expect(await agent.call("computer_act", { app: APP, steps })).toMatchObject({ status: "ok" });
      await vi.waitFor(() => expect(events().at(-1)).toBe("front Finder"), 3000);
    });
    expect(got).toEqual([`front ${APP}`, "front Finder"]);
  });

  it("types nothing into a password field, however the keyboard got there", async () => {
    const { image } = await agent.call("computer_observe", { app: APP, screenshot: true });
    const scale = jpegWidth(Buffer.from(image!, "base64")) / 500;
    // The field has no name, so only macOS can tell what it is. Its centre is 23 points above the canvas.
    const click = { tool: "click", x: 255 * scale, y: 51 * scale };
    const tab = { tool: "press", key: "tab" };
    const title = { tool: "click", name: "Title" };
    const type = { tool: "type", text: "hunter2" };
    const paste = { tool: "press", key: "cmd+v" };
    for (const steps of [
      [click, type],
      [title, tab, type],
      [title, tab, paste],
    ]) {
      const got = await during(async () => {
        const outcome = await agent.call("computer_act", { app: APP, steps });
        expect(outcome).toMatchObject({ status: "handoff" });
      });
      expect(got).toEqual([]);
    }
  });

  it("clicks, holds Shift and types where the app says nothing about its window", async () => {
    const before = front();
    const { text } = await agent.call("computer_list", { app: APP });
    const window_id = Number(/(\d+) .* "Scene"/.exec(text)![1]);
    const { image } = await agent.call("computer_observe", { window_id, screenshot: true });
    const scale = jpegWidth(Buffer.from(image!, "base64")) / 400;
    const at = { x: 100 * scale, y: 132 * scale };
    const got = await during(async () => {
      const steps = [
        { tool: "hover", x: 200 * scale, y: 132 * scale },
        { tool: "double_click", ...at },
        { tool: "click", ...at, count: 3 },
        { tool: "click", ...at, modifiers: ["shift"] },
        { tool: "right_click", ...at },
        { tool: "press", key: "shift+a" },
        { tool: "type", text: "4 Mö" },
        { tool: "press", key: "return" },
      ];
      const outcome = await agent.call("computer_act", { window_id, steps });
      expect(outcome).toMatchObject({ status: "ok" });
      expect(outcome).not.toHaveProperty("foreground");
    });
    expect([...new Set(got.filter((line) => line.startsWith("move")))]).toEqual([
      "move 200 100",
      "move 100 100",
    ]);
    expect(got.filter((line) => !line.startsWith("move"))).toEqual([
      ...[
        "left 100 100 1",
        "left 100 100 2",
        "left 100 100 1",
        "left 100 100 2",
        "left 100 100 3",
        "shift+left 100 100 1",
        "right 100 100 1",
      ],
      ...["key shift+0 A", "key 21 4", "key 49  ", "key shift+46 M", expect.stringMatching(/ ö$/)],
      "key 36",
    ]);
    expect(front()).toBe(before);
  });

  it("draws a curve as one press, many moves and one release, where it was asked to", async () => {
    const before = front();
    // The screenshot is no larger than 1280 px, and the window is 500 points wide.
    const { image } = await agent.call("computer_observe", { app: APP, screenshot: true });
    const scale = jpegWidth(Buffer.from(image!, "base64")) / 500;
    const at = (x: number, y: number) => [Math.round(x * scale), Math.round(y * scale)];
    const got = await during(async () => {
      const curve = [at(100, 200), at(250, 120), at(400, 200), at(250, 300)];
      const steps = [{ tool: "draw", strokes: [curve], smooth: true }];
      expect(await agent.call("computer_act", { app: APP, steps })).toMatchObject({ status: "ok" });
    });
    expect(got.filter((line) => line.startsWith("down"))).toHaveLength(1);
    expect(got.filter((line) => line.startsWith("up"))).toHaveLength(1);
    expect(got.filter((line) => line.startsWith("drag")).length).toBeGreaterThan(60);
    const [, x] = got[0]!.split(" ").map(Number);
    expect(Math.abs(x! - 100)).toBeLessThanOrEqual(1);
    expect(Number(got.at(-1)!.split(" ")[1])).toBeCloseTo(250, -1);
    expect(front()).toBe(before);
  });

  it("starts an app and works in it without bringing it to the front", async () => {
    const before = front();
    const opened = await agent.call("computer_app", { app: "Calculator", action: "launch" });
    expect(opened.text).toContain('"Multiply"');
    const keys = ["All Clear", "7", "Multiply", "6", "Equals"];
    const outcome = await agent.call("computer_act", {
      app: "Calculator",
      steps: keys.map((name) => ({ tool: "click", name })),
    });
    expect(outcome).not.toHaveProperty("foreground");
    const { text } = await agent.call("computer_observe", { app: "Calculator" });
    // Before macOS 27 the result is a text of its own, with a mark for the direction it is written in.
    expect(text).toMatch(/ "\u200e?42"/);
    expect(front()).toBe(before);
  });

  it("still reads an app that replaced itself, as some do when they start for the first time", async () => {
    canvas.kill("SIGUSR1");
    await vi.waitFor(() => expect(events().at(-1)).toBe("ready"), 10_000);
    // Its new window may not be listed yet.
    await vi.waitFor(async () => {
      const { text } = await agent.call("computer_observe", { app: APP });
      expect(text).toMatch(/textfield e\d+ "Title"/);
    }, 3000);
  });
});

/** The width in a JPEG's frame header. */
function jpegWidth(bytes: Buffer): number {
  for (let at = 2; at < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
    if (bytes[at + 1] === 0xc0 || bytes[at + 1] === 0xc2) return bytes.readUInt16BE(at + 7);
  }
  throw new Error("not a JPEG");
}
