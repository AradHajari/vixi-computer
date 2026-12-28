import { describe, expect, it } from "vitest";

import { FrontGuard } from "../src/frontGuard.ts";
import {
  fullscreenToolbarOwner,
  isDialog,
  isFullscreenToolbar,
  type AppWindow,
} from "../src/windows.ts";
import { answer, result, world } from "./helpers.ts";

const chromeMain: AppWindow = {
  appId: "com.google.Chrome",
  name: "Google Chrome",
  pid: 98226,
  windowId: 77683,
  title: "Connect your browser to your agent",
  layer: 0,
  isShown: true,
  closings: 0,
  bounds: { x: 0, y: 121, width: 1470, height: 835 },
  spaceIds: [12],
};

const chromeTabStrip: AppWindow = {
  appId: "com.google.Chrome",
  name: "Google Chrome",
  pid: 98226,
  windowId: 77685,
  title: "",
  layer: 0,
  isShown: true,
  closings: 0,
  bounds: { x: 0, y: 33, width: 1470, height: 41 },
  spaceIds: [12],
};

const chromeOmniboxStrip: AppWindow = {
  appId: "com.google.Chrome",
  name: "Google Chrome",
  pid: 98226,
  windowId: 77684,
  title: "",
  layer: 0,
  isShown: true,
  closings: 0,
  bounds: { x: 0, y: 74, width: 1470, height: 47 },
  spaceIds: [12],
};

const chromeToolbarContainer: AppWindow = {
  appId: "com.google.Chrome",
  name: "Google Chrome",
  pid: 98226,
  windowId: 77686,
  title: "",
  layer: 0,
  isShown: true,
  closings: 0,
  bounds: { x: 0, y: 33, width: 1470, height: 124 },
  spaceIds: [12],
};

const chromeBookmarksStrip: AppWindow = {
  appId: "com.google.Chrome",
  name: "Google Chrome",
  pid: 98226,
  windowId: 30672,
  title: "",
  layer: 0,
  isShown: true,
  closings: 0,
  bounds: { x: 0, y: 74, width: 1470, height: 81 },
  spaceIds: [14],
};

const chromeMainWithBookmarks: AppWindow = {
  ...chromeMain,
  windowId: 30671,
  bounds: { x: 0, y: 155, width: 1470, height: 801 },
  spaceIds: [14],
};

const extensionPopup: AppWindow = {
  appId: "com.google.Chrome",
  name: "Google Chrome",
  pid: 98226,
  windowId: 80418,
  title: "",
  layer: 0,
  isShown: true,
  closings: 0,
  bounds: { x: 1050, y: 80, width: 380, height: 420 },
  spaceIds: [12],
};

describe("fullscreen toolbar filtering", () => {
  it("excludes all stacked macOS fullscreen strips (including tab strip & menu-bar shift) while keeping real popups and narrow/non-macOS dialogs", () => {
    const peers = [
      chromeMain,
      chromeTabStrip,
      chromeOmniboxStrip,
      chromeToolbarContainer,
      extensionPopup,
    ];
    expect(fullscreenToolbarOwner(chromeToolbarContainer, peers, true)?.windowId).toBe(77683);
    expect(fullscreenToolbarOwner(chromeTabStrip, peers, true)?.windowId).toBe(77683);
    expect(fullscreenToolbarOwner(chromeOmniboxStrip, peers, true)?.windowId).toBe(77683);
    expect(isDialog(chromeToolbarContainer, peers, true)).toBe(false);
    expect(isDialog(chromeTabStrip, peers, true)).toBe(false);
    expect(isFullscreenToolbar(extensionPopup, peers, true)).toBe(false);
    expect(isDialog(extensionPopup, peers, true)).toBe(true);

    // Non-notch display where revealed menu bar pushes toolbar to y=30 while content stays at y=0.
    const nonNotchMain: AppWindow = {
      ...chromeMain,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
    };
    const nonNotchBar: AppWindow = {
      ...chromeToolbarContainer,
      bounds: { x: 0, y: 30, width: 1440, height: 100 },
    };
    expect(isFullscreenToolbar(nonNotchBar, [nonNotchMain, nonNotchBar], true)).toBe(true);

    // Bookmarks bar layout on another Space.
    const bookmarkPeers = [chromeMainWithBookmarks, chromeBookmarksStrip];
    expect(fullscreenToolbarOwner(chromeBookmarksStrip, bookmarkPeers, true)?.windowId).toBe(30671);

    // Must NOT match hidden peer or narrow 480x120 dialog or non-macOS platforms.
    const hiddenPeer: AppWindow = { ...chromeMain, isShown: false };
    expect(
      isFullscreenToolbar(chromeToolbarContainer, [hiddenPeer, chromeToolbarContainer], true),
    ).toBe(false);
    const narrowDoc: AppWindow = {
      ...chromeMain,
      windowId: 501,
      bounds: { x: 100, y: 100, width: 480, height: 580 },
    };
    const narrowDialog: AppWindow = {
      ...chromeToolbarContainer,
      windowId: 502,
      bounds: { x: 100, y: 100, width: 480, height: 120 },
    };
    expect(isDialog(narrowDialog, [narrowDoc, narrowDialog], true)).toBe(true);
    expect(isDialog(chromeToolbarContainer, peers, false)).toBe(true);
  });

  it("does not attach a duplicate overlay border to Chrome fullscreen toolbar windows after a real Space switch", async () => {
    const overlaySets: Array<{ windowId: number; state: string }> = [];
    let switchedSpace = false;

    const desktop = world({
      tools: {
        list_apps: () =>
          answer({
            apps: [
              { name: "Google Chrome", bundle_id: "com.google.Chrome", pid: 98226, running: true },
              {
                name: "Safari",
                bundle_id: "com.apple.Safari",
                pid: 500,
                running: true,
                active: true,
              },
            ],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 77683,
                pid: 98226,
                app_name: "Google Chrome",
                title: "Connect your browser to your agent",
                layer: 0,
                is_on_screen: switchedSpace,
                space_ids: [12],
                bounds: { x: 0, y: 121, width: 1470, height: 835 },
              },
              {
                window_id: 77686,
                pid: 98226,
                app_name: "Google Chrome",
                title: "",
                layer: 0,
                is_on_screen: switchedSpace,
                space_ids: [12],
                bounds: { x: 0, y: 33, width: 1470, height: 124 },
              },
              {
                window_id: 77685,
                pid: 98226,
                app_name: "Google Chrome",
                title: "",
                layer: 0,
                is_on_screen: switchedSpace,
                space_ids: [12],
                bounds: { x: 0, y: 33, width: 1470, height: 41 },
              },
              {
                window_id: 51,
                pid: 500,
                app_name: "Safari",
                title: "Start page",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 100, y: 50, width: 800, height: 600 },
              },
            ],
          }),
        get_window_state: ({ window_id }) =>
          answer({
            pid: 98226,
            window_id,
            window_title: window_id === 77683 ? "Connect your browser to your agent" : "",
            elements:
              window_id === 77683
                ? [
                    {
                      element_index: 1,
                      role: "AXButton",
                      label: "Reload",
                      frame: { x: 20, y: 20, w: 60, h: 24 },
                    },
                  ]
                : [],
          }),
        run_steps: () => {
          switchedSpace = true;
          return answer({ steps: [] });
        },
      },
      engine: {
        platform: "darwin",
        focus: async () => ({ here: false }),
        overlay: {
          set: (windowId, state) => {
            overlaySets.push({ windowId, state });
          },
          cursor: async () => ({ ms: 0, visible: true }),
          follow: () => undefined,
          handoff: () => true,
          interactive: () => undefined,
          remove: () => undefined,
          float: async () => false,
          onEvent: () => undefined,
          close: () => undefined,
        },
      },
    });

    await desktop.call("computer_observe", { window_id: 77683 });
    const act = await desktop.call("computer_act", {
      window_id: 77683,
      steps: [{ tool: "click", ref: "e1" }],
    });
    expect(switchedSpace).toBe(true);
    expect(act.status).toBe("ok");
    expect(overlaySets.some((entry) => entry.windowId === 77683 && entry.state === "active")).toBe(
      true,
    );
    expect(overlaySets.some((entry) => entry.windowId === 77686 || entry.windowId === 77685)).toBe(
      false,
    );
    expect(desktop.of("get_window_state").some((args) => args.window_id === 77686)).toBe(false);

    // Listing omits strips, and explicitly observing a strip ID redirects to its owning main window without a duplicate border.
    const listed = await desktop.call("computer_list", { app: "Google Chrome" });
    const listedJson = JSON.stringify(result(listed));
    expect(listedJson).toContain("77683");
    expect(listedJson).not.toContain("77686");
    expect(listedJson).not.toContain("77685");

    const observedStrip = await desktop.call("computer_observe", { window_id: 77686 });
    expect(observedStrip.status).toBe("ok");
    expect(overlaySets.some((entry) => entry.windowId === 77686)).toBe(false);
  });

  it("does not misroute subsequent steps to another Space's titled window when switching Spaces mid-act", async () => {
    let space2Visible = false;
    const stepWindowIds: number[] = [];

    const desktop = world({
      tools: {
        list_apps: () =>
          answer({
            apps: [
              { name: "Google Chrome", bundle_id: "com.google.Chrome", pid: 98226, running: true },
              {
                name: "Safari",
                bundle_id: "com.apple.Safari",
                pid: 500,
                running: true,
                active: true,
              },
            ],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 77683,
                pid: 98226,
                app_name: "Google Chrome",
                title: "Window One",
                layer: 0,
                is_on_screen: space2Visible,
                space_ids: [12],
                bounds: { x: 0, y: 121, width: 1470, height: 835 },
              },
              {
                window_id: 30671,
                pid: 98226,
                app_name: "Google Chrome",
                title: "Window Two",
                layer: 0,
                is_on_screen: space2Visible,
                space_ids: [14],
                bounds: { x: 0, y: 155, width: 1470, height: 801 },
              },
              {
                window_id: 51,
                pid: 500,
                app_name: "Safari",
                title: "Start page",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 100, y: 50, width: 800, height: 600 },
              },
            ],
          }),
        get_window_state: ({ window_id }) =>
          answer({
            pid: 98226,
            window_id,
            window_title: window_id === 77683 ? "Window One" : "Window Two",
            elements: [
              {
                element_index: 1,
                role: "AXButton",
                label: "Go",
                frame: { x: 20, y: 20, w: 60, h: 24 },
              },
            ],
          }),
        run_steps: ({ window_id }) => {
          stepWindowIds.push(Number(window_id));
          space2Visible = true;
          return answer({ steps: [] });
        },
      },
      engine: {
        platform: "darwin",
        focus: async () => ({ here: false }),
      },
    });

    await desktop.call("computer_observe", { window_id: 77683 });
    const act = await desktop.call("computer_act", {
      window_id: 77683,
      steps: [
        { tool: "click", ref: "e1" },
        { tool: "click", name: "Go" },
      ],
    });
    expect(act.status).toBe("ok");
    expect(stepWindowIds).toEqual([77683, 77683]);
  });

  it("keeps steps on a secondary Space's Chrome window across a Space round-trip (off -> on -> off)", async () => {
    let stage = 0; // 0: off, 1: space14 on, 2: off again
    const stepWindowIds: number[] = [];

    const desktop = world({
      tools: {
        list_apps: () =>
          answer({
            apps: [
              { name: "Google Chrome", bundle_id: "com.google.Chrome", pid: 98226, running: true },
              {
                name: "Safari",
                bundle_id: "com.apple.Safari",
                pid: 500,
                running: true,
                active: true,
              },
            ],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 77683,
                pid: 98226,
                app_name: "Google Chrome",
                title: "Window One",
                layer: 0,
                is_on_screen: false,
                space_ids: [12],
                bounds: { x: 0, y: 121, width: 1470, height: 835 },
              },
              {
                window_id: 30671,
                pid: 98226,
                app_name: "Google Chrome",
                title: "Window Two",
                layer: 0,
                is_on_screen: stage === 1,
                space_ids: [14],
                bounds: { x: 0, y: 155, width: 1470, height: 801 },
              },
              {
                window_id: 51,
                pid: 500,
                app_name: "Safari",
                title: "Start page",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 100, y: 50, width: 800, height: 600 },
              },
            ],
          }),
        get_window_state: ({ window_id }) =>
          answer({
            pid: 98226,
            window_id,
            window_title: window_id === 30671 ? "Window Two" : "Window One",
            elements: [
              {
                element_index: 1,
                role: "AXButton",
                label: "Go",
                frame: { x: 20, y: 20, w: 60, h: 24 },
              },
            ],
          }),
        run_steps: ({ window_id }) => {
          stepWindowIds.push(Number(window_id));
          stage++;
          return answer({ steps: [] });
        },
      },
      engine: {
        platform: "darwin",
        focus: async () => ({ here: false }),
      },
    });

    await desktop.call("computer_observe", { window_id: 30671 });
    const act = await desktop.call("computer_act", {
      window_id: 30671,
      steps: [
        { tool: "click", ref: "e1" },
        { tool: "click", name: "Go" },
        { tool: "click", name: "Go" },
      ],
    });
    expect(act.status).toBe("ok");
    expect(stepWindowIds).toEqual([30671, 30671, 30671]);
  });

  it("still detects a genuine new Save/Export dialog that opens simultaneously with a Space switch", async () => {
    let openedDialog = false;
    const stepWindowIds: number[] = [];

    const desktop = world({
      tools: {
        list_apps: () =>
          answer({
            apps: [
              { name: "Pages", bundle_id: "com.apple.iWork.Pages", pid: 600, running: true },
              {
                name: "Safari",
                bundle_id: "com.apple.Safari",
                pid: 500,
                running: true,
                active: true,
              },
            ],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 601,
                pid: 600,
                app_name: "Pages",
                title: "Report.pages",
                layer: 0,
                is_on_screen: openedDialog,
                space_ids: [14],
                bounds: { x: 0, y: 33, width: 1470, height: 923 },
              },
              ...(openedDialog
                ? [
                    {
                      window_id: 619,
                      pid: 600,
                      app_name: "Pages",
                      title: "Export",
                      layer: 0,
                      is_on_screen: true,
                      space_ids: [14],
                      bounds: { x: 400, y: 200, width: 500, height: 320 },
                    },
                  ]
                : []),
              {
                window_id: 51,
                pid: 500,
                app_name: "Safari",
                title: "Start page",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 100, y: 50, width: 800, height: 600 },
              },
            ],
          }),
        get_window_state: ({ window_id }) =>
          answer({
            pid: 600,
            window_id,
            window_title: window_id === 619 ? "Export" : "Report.pages",
            elements: [
              {
                element_index: 1,
                role: "AXButton",
                label: window_id === 619 ? "Save" : "Export",
                frame: { x: 20, y: 20, w: 60, h: 24 },
              },
            ],
          }),
        run_steps: ({ window_id }) => {
          stepWindowIds.push(Number(window_id));
          openedDialog = true;
          return answer({ steps: [] });
        },
      },
      engine: {
        platform: "darwin",
        focus: async () => ({ here: false }),
      },
    });

    await desktop.call("computer_observe", { window_id: 601 });
    const act = await desktop.call("computer_act", {
      window_id: 601,
      steps: [
        { tool: "click", ref: "e1" },
        { tool: "click", name: "Save" },
      ],
    });
    expect(act.status).toBe("ok");
    expect(stepWindowIds).toEqual([601, 619]);
  });

  it("detects a newly opened Export dialog on another Space (e.g. user's active Space) and routes typing there", async () => {
    let dialogOpen = false;
    const stepWindowIds: number[] = [];

    const desktop = world({
      tools: {
        list_apps: () =>
          answer({
            apps: [
              { name: "Pages", bundle_id: "com.apple.iWork.Pages", pid: 600, running: true },
              {
                name: "Safari",
                bundle_id: "com.apple.Safari",
                pid: 500,
                running: true,
                active: true,
              },
            ],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 601,
                pid: 600,
                app_name: "Pages",
                title: "Report.pages",
                layer: 0,
                is_on_screen: false,
                space_ids: [14],
                bounds: { x: 0, y: 33, width: 1470, height: 923 },
              },
              ...(dialogOpen
                ? [
                    {
                      window_id: 700,
                      pid: 600,
                      app_name: "Pages",
                      title: "Export",
                      layer: 0,
                      is_on_screen: true,
                      space_ids: [1],
                      bounds: { x: 400, y: 200, width: 500, height: 320 },
                    },
                  ]
                : []),
              {
                window_id: 51,
                pid: 500,
                app_name: "Safari",
                title: "Start page",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 100, y: 50, width: 800, height: 600 },
              },
            ],
          }),
        get_window_state: ({ window_id }) =>
          answer({
            pid: 600,
            window_id,
            window_title: window_id === 700 ? "Export" : "Report.pages",
            elements: [
              {
                element_index: 1,
                role: "AXButton",
                label: window_id === 700 ? "Save" : "Export",
                frame: { x: 20, y: 20, w: 60, h: 24 },
              },
            ],
          }),
        run_steps: ({ window_id }) => {
          stepWindowIds.push(Number(window_id));
          dialogOpen = true;
          return answer({ steps: [] });
        },
      },
      engine: {
        platform: "darwin",
        focus: async () => ({ here: false }),
      },
    });

    await desktop.call("computer_observe", { window_id: 601 });
    const act = await desktop.call("computer_act", {
      window_id: 601,
      steps: [
        { tool: "click", ref: "e1" },
        { tool: "click", name: "Save" },
      ],
    });
    expect(act.status).toBe("ok");
    expect(stepWindowIds).toEqual([601, 700]);
  });

  it("reopens a previously hidden same-Space dialog on Space entry and pops a dialog that survives a Space round-trip then closes", async () => {
    // Stage 0: both off-screen (619 hidden at start); Stage 1: Space enters & 619 reopens;
    // Stage 2: Space leaves (both off-screen); Stage 3: Space returns (both on-screen);
    // Stage 4: 619 closes while 601 stays on-screen -> next step returns to 601.
    let stage = 0;
    const stepWindowIds: number[] = [];

    const desktop = world({
      tools: {
        list_apps: () =>
          answer({
            apps: [
              { name: "Pages", bundle_id: "com.apple.iWork.Pages", pid: 600, running: true },
              {
                name: "Safari",
                bundle_id: "com.apple.Safari",
                pid: 500,
                running: true,
                active: true,
              },
            ],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 601,
                pid: 600,
                app_name: "Pages",
                title: "Report.pages",
                layer: 0,
                is_on_screen: stage === 1 || stage === 3 || stage === 4,
                space_ids: [14],
                bounds: { x: 0, y: 33, width: 1470, height: 923 },
              },
              {
                window_id: 619,
                pid: 600,
                app_name: "Pages",
                title: "Export",
                layer: 0,
                is_on_screen: stage === 1 || stage === 3,
                space_ids: [14],
                bounds: { x: 400, y: 200, width: 500, height: 320 },
              },
              {
                window_id: 51,
                pid: 500,
                app_name: "Safari",
                title: "Start page",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 100, y: 50, width: 800, height: 600 },
              },
            ],
          }),
        get_window_state: ({ window_id }) =>
          answer({
            pid: 600,
            window_id,
            window_title: window_id === 619 ? "Export" : "Report.pages",
            elements: [
              {
                element_index: 1,
                role: "AXButton",
                label: "Go",
                frame: { x: 20, y: 20, w: 60, h: 24 },
              },
            ],
          }),
        run_steps: ({ window_id }) => {
          stepWindowIds.push(Number(window_id));
          stage++;
          return answer({ steps: [] });
        },
      },
      engine: {
        platform: "darwin",
        focus: async () => ({ here: false }),
      },
    });

    await desktop.call("computer_observe", { window_id: 601 });
    const act = await desktop.call("computer_act", {
      window_id: 601,
      steps: [
        { tool: "click", ref: "e1" },
        { tool: "click", name: "Go" },
        { tool: "click", name: "Go" },
        { tool: "click", name: "Go" },
        { tool: "click", name: "Go" },
      ],
    });
    expect(act.status).toBe("ok");
    expect(stepWindowIds).toEqual([601, 619, 619, 619, 601]);
  });

  it("retries keepBack once on a dead hold and rejects all concurrent callers if the retry is also dead", async () => {
    let calls = 0;
    const guard = new FrontGuard({
      keepBack: async () => {
        calls++;
        return { isOver: calls === 1, end: async () => undefined };
      },
      letForward: async () => ({ isOver: false, end: async () => undefined }),
    });
    const release = await guard.keep({ appId: "com.google.Chrome", pid: 98226 });
    expect(calls).toBe(2);
    release();

    let deadCalls = 0;
    const deadGuard = new FrontGuard({
      keepBack: async () => {
        deadCalls++;
        await new Promise((r) => setTimeout(r, 5));
        return { isOver: true, end: async () => undefined };
      },
      letForward: async () => ({ isOver: false, end: async () => undefined }),
    });
    const [a, b] = await Promise.allSettled([
      deadGuard.keep({ appId: "com.google.Chrome", pid: 98226 }),
      deadGuard.keep({ appId: "com.google.Chrome", pid: 98226 }),
    ]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("rejected");
    expect(deadCalls).toBe(2);
  });
});
