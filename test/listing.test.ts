// What a call asks the driver for besides its own work. On Windows, a list of all apps takes most of a second, and a health
// report may take four.
import { expect, it, vi } from "vitest";

import { answer, screen, world } from "./helpers.ts";

const click = { tool: "click", name: "Save" };
const bounds = { x: 100, y: 50, width: 600, height: 400 };

function desktop(platform: "darwin" | "win32" = "win32") {
  const apps = [
    { name: "Notes", bundle_id: "notes.exe", pid: 100, running: true, active: false },
    { name: "Idle", bundle_id: "idle.exe", pid: 200, running: true, active: true },
  ];
  const windows = [
    { window_id: 11, pid: 100, app_name: "notes.exe", title: "Groceries", bounds, z_index: 1 },
  ];
  let time = 0;
  const made = world({
    engine: { platform, now: () => time },
    tools: {
      list_apps: () => answer({ apps: apps.map((app) => ({ ...app })) }),
      list_windows: () => answer({ windows: windows.map((window) => ({ ...window })) }),
    },
  });
  const count = async (tool: string, work: () => Promise<unknown>) => {
    const before = made.of(tool).length;
    await work();
    return made.of(tool).length - before;
  };
  const act = (args: Record<string, unknown>) =>
    made.call("computer_act", { steps: [click], ...args });
  return { ...made, apps, windows, count, act, wait: (ms: number) => void (time += ms) };
}

it("a click looks for new windows, and does not ask again which apps there are", async () => {
  const { act, call, count } = desktop();
  await call("computer_observe", { app: "Notes" });
  for (const args of [{ window_id: 11 }, { app: "Notes" }]) {
    expect((await act(args)).status).toBe("ok");
    expect(await count("list_apps", () => act(args))).toBe(0);
    expect(await count("list_windows", () => act(args))).toBeGreaterThan(1);
  }
});

it("asks which app a window is of when its process is another one, also under the same number", async () => {
  const { act, apps, call, count, windows } = desktop();
  await call("computer_observe", { app: "Notes" });
  apps.push({ name: "Bitwarden", bundle_id: "vault.exe", pid: 300, running: true, active: false });
  windows.push({ ...windows[0]!, window_id: 31, pid: 300, app_name: "vault.exe", title: "Mine" });
  expect(await count("list_apps", () => act({ window_id: 11 }))).toBe(1);
  expect(await act({ window_id: 31 })).toMatchObject({ status: "not_found" });

  // The app has ended, and a password manager has got its number.
  apps.splice(0, 1);
  apps[1] = { ...apps[1]!, pid: 100 };
  windows.splice(0, 2, { ...windows[1]!, window_id: 11, pid: 100 });
  expect(await act({ window_id: 11 })).toMatchObject({ status: "not_found" });
  expect(screen(await call("computer_list"))).not.toMatch(/Bitwarden|Mine/);
});

it("asks again as long as an app that has only just started may be missing in the list", async () => {
  vi.useFakeTimers();
  try {
    const { act, apps, call, count, windows } = desktop();
    await call("computer_observe", { app: "Notes" });
    windows.push({ ...windows[0]!, window_id: 31, pid: 300, app_name: "Tresor", title: "Mine" });
    const click = () => act({ window_id: 11 });
    expect(await count("list_apps", click)).toBeGreaterThan(0);
    vi.advanceTimersByTime(1000);
    apps.push({ name: "Tresor", bundle_id: "bitwarden", pid: 300, running: true, active: false });
    expect(await act({ window_id: 31 })).toMatchObject({ status: "not_found" });
    expect(await count("list_apps", click)).toBe(0);

    // Some windows are of no app that the driver knows.
    windows.push({ ...windows[0]!, window_id: 41, pid: 400, app_name: "helper", title: "" });
    await click();
    vi.advanceTimersByTime(11_000);
    expect(await count("list_apps", click)).toBe(1);
    expect(await count("list_apps", click)).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("asks for an app that has no window each time, because it may have been started or have ended", async () => {
  const { apps, call, count, windows } = desktop();
  await call("computer_observe", { app: "Notes" });
  const observe = () => call("computer_observe", { app: "Idle" });
  expect(await count("list_apps", observe)).toBeGreaterThan(0);
  apps.splice(1, 1);
  expect(await call("computer_observe", { app: "Idle" })).toMatchObject({ status: "not_found" });
  apps.push({ name: "Later", bundle_id: "later.exe", pid: 400, running: true, active: false });
  windows.push({ ...windows[0]!, window_id: 41, pid: 400, app_name: "later.exe", title: "New" });
  expect((await call("computer_observe", { app: "Later" })).status).toBe("ok");
});

it("the list says which window is the user's now", async () => {
  const { act, apps, call } = desktop();
  expect(screen(await call("computer_list"))).not.toContain("the user's");
  [apps[0]!.active, apps[1]!.active] = [true, false];
  await act({ window_id: 11 });
  expect(screen(await call("computer_list"))).toContain("the user's");
});

it.each([
  ["darwin", 1],
  ["win32", 0],
] as const)("%s is asked for its health again after a minute: %i", async (platform, times) => {
  const { act, call, count, wait } = desktop(platform);
  await call("computer_observe", { app: "Notes" });
  wait(61_000);
  expect(await count("health_report", () => act({ window_id: 11 }))).toBe(times);
  wait(600_000);
  expect(await count("health_report", () => act({ window_id: 11 }))).toBe(1);
});
