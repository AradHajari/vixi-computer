// What a call asks the driver besides its own work. On Windows, a list of all apps takes most of a second, and a health report
// may take four.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { answer, screen, world } from "./helpers.ts";

const steps = [{ tool: "click", name: "Save" }];
const bounds = { x: 100, y: 50, width: 600, height: 400 };
const app = (name: string, bundle_id: string, pid: number, active = false) => ({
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
  };
  const made = world({
    engine: { platform, now: () => performance.now(), isLocked: async () => now.isLocked },
    tools: {
      list_apps: async () => {
        const { apps } = now;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return answer({ apps });
      },
      list_windows: async () => {
        const { windows, delay } = now;
        await new Promise((resolve) => setTimeout(resolve, delay));
        return answer({ windows });
      },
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
  const { act, call, count } = desktop();
  await call("computer_observe", { app: "Notes" });
  for (const args of [{ window_id: 11 }, { app: "Notes" }]) {
    expect((await act(args)).status).toBe("ok");
    expect(await count("list_apps", () => act(args))).toBe(0);
    expect(await count("list_windows", () => act(args))).toBeGreaterThan(1);
  }
  await vi.advanceTimersByTimeAsync(60_000);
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
    const { act, call, now } = desktop();
    await call("computer_observe", { app: "Notes" });
    now.apps = [app("Bitwarden", "vault.exe", 100)];
    if (isLater) {
      now.windows = [];
      await act({ window_id: 11 });
    }
    now.windows = [window(11, 100, name, "Mine")];
    expect(await act({ window_id: 11 })).toMatchObject({ status: "not_found" });
  },
);

it("asks again for a process that is no app yet, and always before the agent may touch its window", async () => {
  const { act, call, count, now } = desktop();
  await call("computer_observe", { app: "Notes" });
  now.windows = [...now.windows, window(31, 300, "Tresor", "Mine")];
  expect(await count("list_apps", () => act({ window_id: 11 }))).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(await count("list_apps", () => act({ window_id: 11 }))).toBe(0);
  now.apps = [...now.apps, app("Tresor", "bitwarden", 300)];
  expect(await call("computer_observe", { window_id: 31 })).toMatchObject({ status: "not_found" });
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

it("nothing is said of the windows of a Windows computer that is locked", async () => {
  const { call, now } = desktop();
  await call("computer_list");
  now.isLocked = true;
  expect(await call("computer_list")).toMatchObject({ code: "desktop_locked" });
});
