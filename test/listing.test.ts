// What a call asks the driver besides its own work. On Windows, a list of all apps takes most of a second, and a health report
// may take four.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WindowDirectory } from "../src/windows.ts";
import { answer, screen, world } from "./helpers.ts";

const steps = [{ tool: "click", name: "Save" }];
const bounds = { x: 100, y: 50, width: 600, height: 400 };
const app = (name: string, bundle_id: string | undefined, pid: number, active = false) => ({
  ...{ name, bundle_id, pid, active },
  running: true,
});
const window = (window_id: number, pid: number, app_name: string, title: string) => ({
  ...{ window_id, pid, app_name, title, bounds },
  z_index: 1,
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Notes with a window, and Idle without one, which is the user's front app. */
function desktop(platform: "darwin" | "win32" = "win32") {
  const now = {
    apps: [app("Notes", "notes.exe", 100), app("Idle", "idle.exe", 200, true)],
    windows: [window(11, 100, "notes.exe", "Groceries")],
    isLocked: false,
    /** How long the driver takes to answer which windows there are. */
    delay: 0,
    /** What the driver does when it is told to start an app: the process number of that. */
    launch: () => 0,
  };
  const made = world({
    engine: { platform, now: () => performance.now(), isLocked: async () => now.isLocked },
    tools: {
      list_apps: async () => {
        const { apps } = now;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return apps.length > 0 ? answer({ apps }) : answer({}, "no apps", { isError: true });
      },
      list_windows: async ({ pid }) => {
        const { windows, delay } = now;
        await new Promise((resolve) => setTimeout(resolve, delay));
        return answer({ windows: windows.filter((w) => pid === undefined || w.pid === pid) });
      },
      launch_app: () => answer({ pid: now.launch() }),
    },
  });
  const call = async (
    name: Parameters<typeof made.call>[0],
    args: Record<string, unknown> = {},
  ) => {
    const outcome = made.call(name, args);
    await vi.advanceTimersByTimeAsync(2000);
    return outcome;
  };
  const act = (args: Record<string, unknown>) => call("computer_act", { steps, ...args });
  const count = async (tool: string, work: () => Promise<unknown>) => {
    const before = made.of(tool).length;
    await work();
    return made.of(tool).length - before;
  };
  return { ...made, now, start: made.call, call, act, count };
}

it("a click looks for new windows, and does not ask again which apps there are", async () => {
  const { act, call, count, now } = desktop();
  // Most programs on Windows have no id, and are called what their file is.
  now.apps = [app("notes.exe", undefined, 100), now.apps[1]!];
  await call("computer_observe", { app: "Notes" });
  for (const args of [{ window_id: 11 }, { app: "Notes" }, { app: "notes.exe" }]) {
    expect((await act(args)).status).toBe("ok");
    expect(await count("list_apps", () => act(args))).toBe(0);
    expect(await count("list_windows", () => act(args))).toBeGreaterThan(1);
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await count("list_apps", () => act({ window_id: 11 }))).toBe(1);
  now.windows = [...now.windows, window(31, 300, "nameless.exe", "")];
  expect(await count("list_apps", () => act({ window_id: 11 }))).toBeGreaterThan(1);
  await vi.advanceTimersByTimeAsync(11_000);
  // For each call from now on, but not for each step.
  expect(await count("list_apps", () => act({ window_id: 11 }))).toBe(1);
});

it("asks which app a window is of when its process is a new one", async () => {
  const { act, call, count, now } = desktop();
  await call("computer_observe", { app: "Notes" });
  now.apps = [...now.apps, app("Bitwarden", "vault.exe", 300)];
  now.windows = [...now.windows, window(31, 300, "vault.exe", "Mine")];
  expect(await count("list_apps", () => act({ window_id: 11 }))).toBe(1);
  expect(await act({ window_id: 31 })).toMatchObject({ status: "not_found" });
  expect(screen(await call("computer_list"))).not.toMatch(/Bitwarden|Mine/);
});

it.each([
  ["at once, with another name", "vault.exe", false],
  ["after a while, with the same name", "notes.exe", true],
])(
  "asks again when a process has the number of one that has ended: %s",
  async (_, name, isLater) => {
    const { act, call, count, now } = desktop();
    now.windows = [...now.windows, window(21, 200, "idle.exe", "Nothing")];
    const rest = now.windows.slice(1);
    await call("computer_observe", { app: "Notes" });
    now.apps = [app("Bitwarden", "vault.exe", 100), now.apps[1]!];
    if (isLater) {
      now.windows = rest;
      expect(await count("list_apps", () => act({ window_id: 21 }))).toBe(0);
    }
    now.windows = [window(11, 100, name, "Mine"), ...rest];
    expect(await act({ window_id: 11 })).toMatchObject({ status: "not_found" });
  },
);

it("does not take a process for the one that had its number after a time without an answer", async () => {
  let apps = [app("Notes", "notes.exe", 100)];
  let windows = [window(11, 100, "notes.exe", "Groceries")];
  const read = async (tool: string) =>
    tool === "list_windows" ? answer({ windows }) : answer({ apps }, "", { isError: !apps.length });
  const directory = new WindowDirectory(read, "win32");
  await directory.list();
  apps = [];
  windows = [window(11, 100, "vault.exe", "Mine")];
  await expect(directory.listWindows()).rejects.toThrow("list_apps");
  await vi.advanceTimersByTimeAsync(11_000);
  apps = [app("Bitwarden", "vault.exe", 100)];
  await directory.listWindows();
  expect(directory.known(11)?.name).toBe("Bitwarden");
});

const vault = app("Tresor", "com.bitwarden.desktop", 300);
describe.each([
  ["that is not there", []],
  ["that is not running", [{ ...vault, running: false }]],
  ["without an id", [{ ...vault, bundle_id: undefined }]],
])("an app %s for the driver at first, and a blocked one later", (_, before) => {
  async function unnamed() {
    const made = desktop("darwin");
    const { call, now } = made;
    await call("computer_observe", { app: "Notes" });
    const { apps } = now;
    now.apps = [...apps, ...before];
    now.windows = [...now.windows, window(31, 300, "Tresor", "Mine")];
    await call("computer_observe", { window_id: 11 });
    await vi.advanceTimersByTimeAsync(11_000);
    return { ...made, name: () => void (now.apps = [...apps, vault]) };
  }

  const inStep = [...steps, { ...steps[0]!, window_id: 31 }];
  it.each([
    ["it is read", "not_found", "computer_observe", { window_id: 31 }],
    [
      "it is read with another",
      "not_found",
      "computer_observe",
      { app: "Notes", window_ids: [11, 31] },
    ],
    ["a later step is in it", "blocked", "computer_act", { app: "Notes", steps: inStep }],
  ] as const)("is refused when %s", async (_, status, tool, args) => {
    const { call, name } = await unnamed();
    expect((await call(tool, args)).status).toBe("ok");
    name();
    const refused = await call(tool, args);
    expect(refused.status).toBe(status);
    // Before the first step, not after it.
    expect(refused).not.toHaveProperty("completedCount");
  });

  it("is not read when it is what another app starts", async () => {
    const { call, name, now } = await unnamed();
    now.launch = () => (name(), 300);
    expect(screen(await call("computer_app", { action: "launch", app: "Idle" }))).not.toMatch(
      /Mine|Tresor/,
    );
  });
});

it("asks for an app that has no window each time, because it may have been started or have ended", async () => {
  const { call, count, now } = desktop();
  await call("computer_observe", { app: "Notes" });
  now.apps = [now.apps[0]!, app("Later", "later.exe", 400)];
  const observe = (name: string) => call("computer_observe", { app: name });
  expect(await observe("Idle")).toMatchObject({
    message: "no running app Idle: call computer_list",
  });
  expect(await observe("Later")).not.toMatchObject({
    message: expect.stringMatching("no running"),
  });
  now.windows = [...now.windows, window(41, 400, "later.exe", "New")];
  await observe("Later");
  expect(await count("list_apps", () => observe("Later"))).toBe(0);
  // Once for all apps, and once for what this one may be called in another language.
  expect(await count("list_apps", () => observe("Nope"))).toBe(2);
});

it("does not take an app for one whose id only ends differently", async () => {
  const { call, now } = desktop("darwin");
  now.apps = [
    app("Editor", "com.example.editor.app", 500),
    app("Studio", "com.example.editor", 600),
  ];
  now.windows = [window(61, 600, "Studio", "Second"), window(51, 500, "Editor", "First")];
  for (const [id, own, other] of [
    ["com.example.editor", "Second", "First"],
    ["com.example.editor.app", "First", "Second"],
  ] as const) {
    for (const args of [{ app: id }, { app: id, action: "launch" }]) {
      const tool = "action" in args ? "computer_app" : "computer_observe";
      const seen = screen(await call(tool, args));
      expect(seen).toContain(own);
      expect(seen).not.toContain(other);
    }
  }
  expect(screen(await call("computer_observe", { app: "Editor.app" }))).toContain("First");
});

it("finds the window of an app that has a helper with the same name and no id", async () => {
  const { call, now } = desktop("darwin");
  now.apps = [app("Notes", undefined, 90), app("Notes", "com.apple.Notes", 100)];
  now.windows = [...now.windows, window(9, 90, "Notes", "Helper")];
  const seen = await call("computer_observe", { app: "Notes", window_id: 11 });
  expect(screen(seen)).toContain("Groceries");
});

it("starts an app by its id, also when that ends like a file", async () => {
  const { call, now, of } = desktop("darwin");
  const editor = app("Editor", "com.example.editor.app", 500);
  now.apps = [...now.apps, { ...editor, pid: 0, running: false }];
  now.launch = () => {
    now.apps = [...now.apps.slice(0, -1), editor];
    now.windows = [...now.windows, window(51, 500, "Editor", "First")];
    return 500;
  };
  await call("computer_app", { app: "com.example.editor.app", action: "launch" });
  expect(of("launch_app")).toMatchObject([{ bundle_id: "com.example.editor.app" }]);
});

it("finds an app by another of its names, though one that has ended was called so", async () => {
  const { call, now } = desktop();
  const preview = { ...app("Aperçu", "com.apple.Preview", 500), launch_path: "/Preview.app" };
  now.apps = [app("Preview", "other.preview", 600), preview];
  now.windows = [window(51, 500, "Aperçu", "Facture")];
  await call("computer_observe", { window_id: 51 });
  now.apps = [preview];
  const args = { app: "Preview", window_id: 51 };
  expect((await call("computer_observe", args)).status).toBe("ok");
});

it("the list says which window is the user's now, also with another agent at work", async () => {
  const { call, now } = desktop();
  expect(screen(await call("computer_list"))).not.toContain("the user's");
  now.apps = [app("Notes", "notes.exe", 100, true), app("Idle", "idle.exe", 200)];
  const [list] = await Promise.all([
    call("computer_list"),
    call("computer_observe", { window_id: 11 }),
  ]);
  expect(screen(list)).toContain("the user's");
});

it("a slow list does not close a window that has opened meanwhile", async () => {
  const { act, call, now, start } = desktop();
  await call("computer_list");
  now.delay = 100;
  const slow = start("computer_list");
  await vi.advanceTimersByTimeAsync(50);
  now.delay = 0;
  now.windows = [...now.windows, window(12, 100, "notes.exe", "Recipes")];
  const [seen] = await Promise.all([call("computer_observe", { window_id: 12 }), slow]);
  const ref = /(e\d+) "Save"/.exec(screen(seen))![1];
  expect((await act({ window_id: 12, steps: [{ tool: "click", ref }] })).status).toBe("ok");
});

it.each([
  ["darwin", 60_000],
  ["win32", 600_000],
] as const)("a good health report of %s counts for %i ms", async (platform, ms) => {
  const { call, count, of } = desktop(platform);
  const start = performance.now();
  const at = (time: number) => vi.advanceTimersByTimeAsync(start + time - performance.now());
  const list = () => call("computer_list");
  await list();
  expect(of("health_report")).toHaveLength(1);
  await at(ms - 100);
  expect(await count("health_report", list)).toBe(0);
  await at(ms + 2100);
  expect(await count("health_report", list)).toBe(1);
});

it("a list that is waiting for another one ends when it is cancelled", async () => {
  const { engine, now, start } = desktop();
  now.delay = 1000;
  const lists = [start("computer_list"), start("computer_list")];
  await vi.advanceTimersByTimeAsync(1100);
  await engine.stop();
  expect(await Promise.all(lists)).toMatchObject([{ status: "ok" }, { code: "stopped" }]);
});

it("nothing is said of the windows of a Windows computer that is locked", async () => {
  const { call, now } = desktop();
  await call("computer_list");
  now.isLocked = true;
  expect(await call("computer_list")).toMatchObject({ code: "desktop_locked" });
});
