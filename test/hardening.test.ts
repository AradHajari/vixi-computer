import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import { describe, expect, it } from "vitest";

import { ConsentStore } from "../src/consent.ts";
import { startConsentPage } from "../src/consentPage.ts";
import { acquireLock } from "../src/daemon.ts";
import { FrontGuard } from "../src/frontGuard.ts";
import { addToSettings } from "../src/install.ts";
import { ForegroundGate } from "../src/leases.ts";
import { isOlder } from "../src/mcpServer.ts";
import { hasNew, outlineOf } from "../src/outline.ts";
import { isPasswordField } from "../src/passwords.ts";
import { isBlockedApp, isProtectedApp, isSensitiveBlocked, wrapScreenText } from "../src/policy.ts";
import { privateAtAddress, privateInside, privateInTitle } from "../src/private.ts";
import { redactSecrets } from "../src/redact.ts";
import { StreamHub } from "../src/stream.ts";
import { keysOf, validateToolArgs } from "../src/tools.ts";
import { imageSize } from "../src/windowMemory.ts";
import { answer, png, screen, tempDir, world } from "./helpers.ts";

const click = (args: Record<string, unknown>) => ({ tool: "click", ...args });

describe("Option A hardening regressions", () => {
  it("prevents agents from reading or navigating to Vixi's own consent page in a browser", () => {
    const safari = { appId: "com.apple.Safari", name: "Safari" };
    expect(privateInTitle(safari, "Vixi Computer Use")).toBe("Vixi Computer Use");
    expect(privateInTitle(safari, "Vixi Computer Use — Safari")).toBe("Vixi Computer Use");
    const token = "a".repeat(48);
    expect(privateAtAddress(`http://127.0.0.1:54321/?t=${token}`)).toBe("Vixi Computer Use");
    expect(privateAtAddress(`http://localhost:54321/respond?t=${token}`)).toBe("Vixi Computer Use");
    expect(privateAtAddress(`http://[::1]:54321/?t=${token}`)).toBe("Vixi Computer Use");
    expect(privateAtAddress("http://127.0.0.1:3000/dashboard")).toBeUndefined();
  });

  it("hardens consent page against DNS rebinding Host headers and multi-chunk oversized POSTs", async () => {
    const page = await startConsentPage(async () => [
      { requestId: "r1", reason: "clipboard", appId: "clipboard", threadId: "t1" },
    ]);
    try {
      const url = new URL(page.issueUrl({ requestId: "r1" }));
      // Spoofed Host header -> 403
      const dnsRebindStatus = await new Promise<number>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            hostname: "127.0.0.1",
            port: Number(url.port),
            path: `${url.pathname}${url.search}`,
            method: "GET",
            headers: { host: "evil.example.com" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(dnsRebindStatus).toBe(403);

      // Multi-chunk oversized POST must return 413 without crashing server (ERR_HTTP_HEADERS_SENT)
      const postUrl = new URL(page.issueUrl({ requestId: "r1" }));
      const multiChunkStatus = await new Promise<number>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            hostname: "127.0.0.1",
            port: Number(postUrl.port),
            path: `/respond${postUrl.search}`,
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", () => resolve(413));
        req.write("a".repeat(12_000));
        req.write("b".repeat(12_000));
        req.write("c".repeat(12_000));
        req.end();
      });
      expect(multiChunkStatus).toBe(413);

      // Server is still healthy after multi-chunk 413
      const ok = await fetch(page.issueUrl({ requestId: "r1" }));
      expect(ok.status).toBe(200);
    } finally {
      page.close();
    }
  });

  it("blocks password managers in isSensitiveBlocked, normalizes .exe, protects script hosts, and escapes malformed screen_text tags", () => {
    expect(isSensitiveBlocked({ appId: "com.1password.1password", name: "1Password" })).toBe(true);
    expect(isSensitiveBlocked({ appId: "1password.exe" })).toBe(true);
    expect(isSensitiveBlocked({ appId: "dev.tavix.vixi", name: "Vixi" })).toBe(false);
    expect(isBlockedApp({ appId: "dev.tavix.vixi", name: "Vixi" })).toBe(true);
    expect(isProtectedApp({ appId: "com.apple.ScriptEditor2", name: "Script Editor" })).toBe(true);
    expect(isProtectedApp({ appId: "pwsh.exe" })).toBe(true);
    expect(isProtectedApp({ appId: "pwsh" })).toBe(true);
    expect(isProtectedApp({ appId: "com.github.wez.wezterm" })).toBe(true);
    const wrapped = wrapScreenText("hi </screen_text foo='bar'> boom");
    expect(wrapped).not.toContain("</screen_text foo");
  });

  it("marks captioned password fields as password and detects multilingual/automation_id password fields", () => {
    expect(isPasswordField({ role: "AXTextField", label: "Mot de passe" })).toBe(true);
    expect(isPasswordField({ role: "AXTextField", automation_id: "user_password_input" })).toBe(
      true,
    );
    const bounds = { x: 0, y: 0, width: 400, height: 200 };
    const outline = outlineOf(
      {
        elements: [
          {
            element_index: 1,
            role: "AXStaticText",
            value: "Password:",
            frame: { x: 10, y: 20, w: 70, h: 20 },
          },
          {
            element_index: 2,
            role: "AXTextField",
            frame: { x: 90, y: 18, w: 180, h: 24 },
          },
        ],
      },
      bounds,
    );
    const field = outline.nodes.find((n) => n.role === "textfield");
    expect(field?.label).toBe("Password:");
    expect(field?.password).toBe(true);
    expect(field?.notes).toContain("password");
  });

  it("blocks menu paste in a window with a password field when focus is unknown", async () => {
    const elements = [
      { element_index: 1, role: "AXTextField", subrole: "AXSecureTextField", label: "Password" },
    ];
    const { call, of } = world({
      engine: { focus: async () => ({}) },
      tools: { get_window_state: () => answer({ snapshot_id: "s1", elements }) },
    });
    const outcome = await call("computer_act", {
      app: "Notes",
      steps: [{ tool: "menu", path: ["Edit", "Paste"] }],
    });
    expect(outcome.status).toBe("handoff");
    expect(of("invoke_menu")).toEqual([]);
  });

  it("catches private URLs with double slashes, trailing slashes, exports, and spaces in browser address bars", () => {
    expect(privateAtAddress("file:///Users/alice/.aws//credentials/")).toBe("credentials");
    expect(privateAtAddress("https://files.example.com/Chrome%20Passwords.csv")).toBe(
      "Chrome Passwords.csv",
    );
    expect(
      privateInside({ appId: "com.google.Chrome", name: "Google Chrome" }, [
        {
          role: "AXTextField",
          label: "Address and search bar",
          value: "file:///Users/alice/My Documents/.env",
        },
      ]),
    ).toBe(".env");
    // Unanchored substring in app name should not bypass privateInside
    expect(
      privateInside({ appId: "com.example.LinearAlgebra", name: "LinearAlgebra" }, [
        { role: "AXTab", label: ".env", selected: true },
      ]),
    ).toBe(".env");
  });

  it("redacts PGP keys, truncated PEM keys, URL userinfo, AWS STS keys, and Cookie/X-Api-Key headers", () => {
    expect(
      redactSecrets(
        "-----BEGIN PGP PRIVATE KEY BLOCK-----\nabcdef1234567890\n-----END PGP PRIVATE KEY BLOCK-----",
      ),
    ).toBe("[REDACTED PRIVATE KEY]");
    expect(redactSecrets("-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIPartialScrolledKey12345")).toBe(
      "[REDACTED PRIVATE KEY]",
    );
    expect(redactSecrets("postgres://admin:s3cr3t@db.internal:5432/app")).toBe(
      "postgres://admin:[REDACTED]@db.internal:5432/app",
    );
    expect(redactSecrets("ASIA1234567890ABCDEF")).toBe("[REDACTED]");
    expect(redactSecrets("Cookie: sid=abc123; csrf=xyz")).toBe("Cookie: [REDACTED]");
    expect(redactSecrets("X-Api-Key: secret-value")).toBe("X-Api-Key: [REDACTED]");
    expect(redactSecrets("glpat-1234567890abcdefghij")).toBe("[REDACTED]");
  });

  it("does not deadlock ForegroundGate if hold.end() rejects, and aborts while queued", async () => {
    let calls = 0;
    const gate = new ForegroundGate({
      idleMs: async () => 5000,
      wait: async () => undefined,
      frontmost: async () => ({ pid: 1, windowId: 1 }),
      restore: async () => undefined,
      letForward: async () => ({
        isOver: false,
        end: async () => {
          if (++calls === 1) throw new Error("socket broke");
        },
      }),
    });
    const ac = new AbortController();
    const first = await gate.take(ac.signal, [10]);
    const queuedAc = new AbortController();
    const queued = gate.take(queuedAc.signal, [20]);
    queuedAc.abort(new Error("cancelled"));
    await expect(queued).rejects.toThrow("cancelled");
    await expect(first.end()).rejects.toThrow("socket broke");
    // Mutex must still be released so a third caller proceeds cleanly.
    const third = await gate.take(new AbortController().signal, [30]);
    await third.end();
  });

  it("recovers FrontGuard.keep() refcount and rejected hold promise on failure", async () => {
    let attempt = 0;
    const guard = new FrontGuard({
      keepBack: async () => {
        if (++attempt === 1) throw new Error("app down");
        return { isOver: false, end: async () => undefined };
      },
      letForward: async () => ({ isOver: false, end: async () => undefined }),
    });
    await expect(guard.keep({ appId: "com.apple.Notes", pid: 100 })).rejects.toThrow("app down");
    const release = await guard.keep({ appId: "com.apple.Notes", pid: 100 });
    release();
    expect(attempt).toBe(2);
  });

  it("recovers from a 0-byte stale daemon.lock file", () => {
    const dir = tempDir();
    NodeFS.writeFileSync(NodePath.join(dir, "daemon.lock"), "");
    const release = acquireLock(dir);
    expect(release).toBeDefined();
    release?.();
  });

  it("handles StreamHub re-entrant subscribe on ended() without killing the new stream", async () => {
    let captures = 0;
    let resubscribedId = "";
    const hub = new StreamHub({
      capture: async () => {
        captures++;
        return captures === 1
          ? undefined
          : { mime: "image/jpeg", data: "ok", width: 10, height: 10 };
      },
    });
    hub.subscribe(
      7,
      {
        frame: () => {},
        ended: () => {
          resubscribedId = hub.subscribe(7, { frame: () => {}, ended: () => {} }, 10);
        },
      },
      10,
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(resubscribedId).not.toBe("");
    expect(hub.activeWindows).toEqual([7]);
    hub.stopAll();
  });

  it("parses JPEG dimensions even with >10 KB ICC/EXIF header segments", () => {
    const iccPayload = new Array<number>(12_000).fill(0x41);
    const len = iccPayload.length + 2;
    const app2 = [0xff, 0xe2, (len >> 8) & 0xff, len & 0xff, ...iccPayload];
    const sof0 = [0xff, 0xc0, 0x00, 0x0b, 0x08, 0x04, 0x38, 0x07, 0x80, 0x01, 0x01, 0x11, 0x00];
    const jpeg = Buffer.from([0xff, 0xd8, ...app2, ...sof0]).toString("base64");
    expect(imageSize(jpeg)).toEqual({ width: 1920, height: 1080 });
  });

  it("requires full duplicate count in hasNew() and returns false when before is undefined", () => {
    const mk = (value: string) =>
      outlineOf({ elements: [{ element_index: 1, role: "AXTextArea", value }] }, undefined);
    expect(hasNew(undefined, mk("hello"), "hello")).toBe(false);
    expect(hasNew(mk(""), mk("foo"), "foo\nfoo")).toBe(false);
    expect(hasNew(mk(""), mk("foo\nfoo"), "foo\nfoo")).toBe(true);
  });

  it("right-clicks a text with a ref by itself where the driver would need the front", async () => {
    const frame = { x: 100, y: 100, w: 400, h: 5000 };
    const elements = [{ element_index: 1, role: "AXTextArea", value: "Hello", frame }];
    const { call, of, byHand } = world({
      tools: {
        get_window_state: () => answer({ snapshot_id: "s1", elements }),
        run_steps: () => answer({ code: "background_unavailable" }, "", { isError: true }),
      },
    });
    await call("computer_observe", { app: "Notes" });
    const outcome = await call("computer_act", {
      app: "Notes",
      steps: [{ tool: "right_click", ref: "e1" }],
    });
    expect(outcome.status).toBe("ok");
    expect(byHand).toEqual(["11 right 1 at 200,225"]);
    expect(of("bring_to_front")).toEqual([]);
  });

  it("finds a sidebar entry by its exact text, not a partial substring", async () => {
    const elements = [
      { element_index: 1, role: "AXOutline", label: "Sidebar", depth: 1 },
      { element_index: 2, role: "AXRow", depth: 2 },
      { element_index: 3, role: "AXStaticText", value: "Sound", depth: 3 },
    ];
    const { call, of } = world({
      tools: { get_window_state: () => answer({ snapshot_id: "s1", elements }) },
    });
    expect(
      (await call("computer_act", { app: "Notes", steps: [click({ name: "sound" })] })).status,
    ).toBe("ok");
    expect(of("run_steps")).toHaveLength(1);
    expect(
      (await call("computer_act", { app: "Notes", steps: [click({ name: "Soun" })] })).status,
    ).toBe("error");
  });

  it("validates wait text/gone, modifiers, booleans, keysOf spacing, tailAudit NaN, isOlder prerelease, and addToSettings", () => {
    expect(
      validateToolArgs("computer_act", {
        app: "Notes",
        steps: [{ tool: "wait", ms: 100, text: 123 }],
      }),
    ).toMatch(/text must be/);
    expect(
      validateToolArgs("computer_act", {
        app: "Notes",
        steps: [{ tool: "wait", text: "a", gone: "b" }],
      }),
    ).toMatch(/not both/);
    expect(
      validateToolArgs("computer_act", {
        app: "Notes",
        steps: [{ tool: "click", ref: "e1", modifiers: "cmd" }],
      }),
    ).toMatch(/modifiers/);
    expect(validateToolArgs("computer_observe", { app: "Notes", screenshot: "false" })).toMatch(
      /boolean/,
    );
    expect(keysOf("cmd + shift + s")).toEqual(["cmd", "shift", "s"]);
    expect(isOlder("2.0.0-beta.1", "2.0.4")).toBe(true);

    const dir = tempDir();
    const store = new ConsentStore({ device: "test", home: dir });
    for (let i = 0; i < 60; i++) store.audit({ type: "observe", i });
    expect(store.tailAudit(Number.NaN)).toHaveLength(50);

    const badJson = NodePath.join(dir, "null.json");
    NodeFS.writeFileSync(badJson, "null");
    expect(addToSettings(badJson)).toMatch(/JSON/);
    const arrJson = NodePath.join(dir, "arr.json");
    NodeFS.writeFileSync(arrJson, "[]");
    expect(addToSettings(arrJson)).toMatch(/JSON/);
  });

  it("does not piggyback a protected app's once grant across multiple windows in one call", async () => {
    const { call, consent } = world({
      tools: {
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 41,
                pid: 400,
                title: "zsh 1",
                bounds: { x: 0, y: 0, width: 500, height: 400 },
              },
              {
                window_id: 42,
                pid: 400,
                title: "zsh 2",
                bounds: { x: 0, y: 0, width: 500, height: 400 },
              },
            ],
          }),
      },
    });
    const first = await call("computer_observe", { window_ids: [41, 42] });
    if (first.status !== "consent_required") throw new Error("expected consent for 41");
    consent.respond(first.requestId, "once");
    // Window 42 must still ask separately rather than piggybacking on window 41's approval.
    const second = await call("computer_observe", { window_ids: [41, 42] });
    expect(second.status).toBe("consent_required");
    if (second.status !== "consent_required") throw new Error("expected consent for 42");
    consent.respond(second.requestId, "once");
    const done = await call("computer_observe", { window_ids: [41, 42] });
    expect(done.status).toBe("ok");
  });

  it("respects write leases on kill and blocks killing blocked apps", async () => {
    const { call, consent } = world();
    expect(await call("computer_app", { app: "1Password", action: "kill" })).toMatchObject({
      status: "blocked",
    });
    // Thread A holds Notes window 11 write lease
    expect(
      (
        await call(
          "computer_act",
          { app: "Notes", steps: [click({ name: "Save" })] },
          { threadId: "a" },
        )
      ).status,
    ).toBe("ok");
    // Thread B cannot kill Notes while Thread A holds the lease
    expect(
      await call("computer_app", { app: "Notes", action: "kill" }, { threadId: "b" }),
    ).toMatchObject({
      status: "error",
      code: "lease_busy",
    });
    // Thread A itself gets consent_required for kill
    const own = await call("computer_app", { app: "Notes", action: "kill" }, { threadId: "a" });
    expect(own.status).toBe("consent_required");
    if (own.status === "consent_required") consent.respond(own.requestId, "once");
    expect(screen(await call("computer_list"))).toContain("Notes");
  });

  describe("a picture of the full screen", () => {
    const args = { full_screen: true };
    const sheet = { appId: "com.apple.SecurityAgent", name: "SecurityAgent" };
    const notes = { appId: "com.apple.Notes", name: "Notes" };
    /** The driver lists only Notes, as it does while a password prompt lies above everything. */
    const withScreen = (onScreen: () => Promise<Array<typeof notes>>, shoot = () => {}) => {
      const it = world({
        engine: { onScreen },
        tools: {
          list_windows: () =>
            answer({ windows: [{ window_id: 11, pid: 100, title: "Groceries" }] }),
          get_desktop_state: () => {
            shoot();
            return answer({}, "", { image: { mime: "image/png", data: "made-up" } });
          },
        },
      });
      const allow = async () => {
        const asked = await it.call("computer_observe", args);
        if (asked.status !== "consent_required") throw new Error("the full screen needs a yes");
        it.consent.respond(asked.requestId, "once");
      };
      return { ...it, allow };
    };

    it("is not taken while a password prompt is there that the driver does not list", async () => {
      let shown = [notes, sheet];
      const { allow, call, of } = withScreen(async () => shown);
      await allow();
      expect(await call("computer_observe", args)).toMatchObject({ status: "blocked" });
      expect(of("get_desktop_state")).toEqual([]);
      // The approval was not used up.
      shown = [notes];
      expect((await call("computer_observe", args)).status).toBe("ok");
    });

    it("is thrown away when a password prompt came up meanwhile", async () => {
      const shown = [notes];
      const { allow, call } = withScreen(
        async () => shown,
        () => shown.push(sheet),
      );
      await allow();
      const outcome = await call("computer_observe", args);
      expect(outcome.status).toBe("blocked");
      expect(JSON.stringify(outcome)).not.toContain("made-up");
    });

    it("is not taken when nobody can say what is on the screen", async () => {
      const { allow, call, of } = withScreen(async () => {
        throw new Error("the app went quiet");
      });
      await allow();
      expect((await call("computer_observe", args)).status).toBe("error");
      expect(of("get_desktop_state")).toEqual([]);
    });

    it("needs a new approval after Stop", async () => {
      let stop = async () => {};
      const { allow, call, engine } = withScreen(
        async () => [notes],
        () => void stop(),
      );
      stop = async () => void (await engine.stop("t1"));
      await allow();
      expect((await call("computer_observe", args)).status).not.toBe("ok");
      stop = async () => {};
      expect((await call("computer_observe", args)).status).toBe("consent_required");
    });
  });

  describe("an entry that is scrolled out of sight", () => {
    const REFUSED =
      'found the same AXButton "General" again, but: Background input refused (element_outside_target_window): take a fresh snapshot';
    /** A sidebar with room for one entry, which a scroll moves by one. macOS gives those out of sight no size. */
    const sidebar = (at: number, moves = true) => {
      const names = ["General", "Sound", "Keyboard"];
      const read = () => [
        {
          element_index: 1,
          role: "AXOutline",
          label: "Sidebar",
          frame: { x: 100, y: 50, w: 200, h: 100 },
        },
        ...names.map((label, i) => ({
          element_index: i + 2,
          parent_index: 1,
          role: "AXButton",
          label,
          frame: i === at ? { x: 110, y: 60, w: 100, h: 30 } : { x: -350, y: 811, w: 0, h: 0 },
        })),
      ];
      const done: string[] = [];
      const it = world({
        tools: {
          get_window_state: () => answer({ snapshot_id: "s1", elements: read() }),
          run_steps: ({ steps }) => {
            const [{ tool, args }] = steps as [{ tool: string; args: Record<string, unknown> }];
            const row = Number(String(args.element_token).split(":")[1]) - 2;
            if (tool === "scroll") {
              done.push(`scroll ${String(args.direction)}`);
              if (moves) at += args.direction === "up" ? -1 : 1;
              return answer({ steps: [] });
            }
            if (row !== at) return answer({}, REFUSED, { isError: true });
            done.push(`${tool} ${names[row]}`);
            return answer({ steps: [] });
          },
        },
      });
      return { ...it, done };
    };

    it("is scrolled to, whichever way it is, and clicked once", async () => {
      for (const [at, name, way] of [
        [2, "General", "up"],
        [0, "Keyboard", "down"],
      ] as const) {
        const { call, done } = sidebar(at);
        const outcome = await call("computer_act", { app: "Notes", steps: [click({ name })] });
        expect(outcome.status).toBe("ok");
        expect(done).toEqual([`scroll ${way}`, `scroll ${way}`, `click ${name}`]);
      }
    });

    it("is not looked for without end, and the agent hears why", async () => {
      const { call, done } = sidebar(2, false);
      const steps = [click({ name: "General" })];
      const outcome = await call("computer_act", { app: "Notes", steps });
      expect(outcome).toMatchObject({ status: "error" });
      expect(JSON.stringify(outcome)).toContain("out of sight: scroll to it first");
      expect(done.length).toBeLessThanOrEqual(10);
      expect(done.join()).not.toContain("click");
    });
  });

  it("preserves foreground mutex exclusion when a queued middle waiter B is cancelled between A and C", async () => {
    const events: string[] = [];
    const gate = new ForegroundGate({
      idleMs: async () => 5000,
      wait: async () => undefined,
      frontmost: async () => ({ pid: 1 }),
      restore: async () => undefined,
      letForward: async () => undefined,
    });
    const a = new AbortController();
    const b = new AbortController();
    const c = new AbortController();
    let releaseA!: () => void;
    const holdA = new Promise<void>((resolve) => (releaseA = resolve));

    const runA = gate.run(
      async () => {
        events.push("A-enter");
        await holdA;
        events.push("A-exit");
      },
      a.signal,
      [10],
    );
    await new Promise((r) => setTimeout(r, 10));
    const runB = gate
      .run(async () => void events.push("B-enter"), b.signal, [20])
      .catch(() => "B-aborted");
    const runC = gate.run(async () => void events.push("C-enter"), c.signal, [30]);
    b.abort(new Error("cancelled"));
    expect(await runB).toBe("B-aborted");
    await new Promise((r) => setTimeout(r, 10));
    // C MUST NOT have entered while A still holds the foreground!
    expect(events).toEqual(["A-enter"]);
    releaseA();
    await Promise.all([runA, runC]);
    expect(events).toEqual(["A-enter", "A-exit", "C-enter"]);
  });

  it("strips values from direct and caption-promoted password fields in outlines", () => {
    const direct = outlineOf(
      {
        elements: [
          {
            element_index: 1,
            role: "AXTextField",
            label: "Password",
            value: "samplePlainText",
            frame: { x: 10, y: 10, w: 100, h: 24 },
          },
        ],
      },
      { x: 0, y: 0, width: 400, height: 300 },
    );
    expect(direct.nodes[0]?.password).toBe(true);
    expect(direct.nodes[0]?.value).toBeUndefined();

    const captioned = outlineOf(
      {
        elements: [
          { element_index: 1, role: "AXGroup", frame: { x: 0, y: 0, w: 400, h: 100 } },
          {
            element_index: 2,
            parent_index: 1,
            role: "AXStaticText",
            value: "Password:",
            frame: { x: 10, y: 20, w: 70, h: 20 },
          },
          {
            element_index: 3,
            parent_index: 1,
            role: "AXTextField",
            value: "captionedSecret",
            frame: { x: 90, y: 18, w: 180, h: 24 },
          },
        ],
      },
      { x: 0, y: 0, width: 400, height: 300 },
    );
    const field = captioned.nodes.find((n) => n.role === "textfield");
    expect(field?.password).toBe(true);
    expect(field?.value).toBeUndefined();
  });

  it("requires multiline hasNew matches in order and blocks universalAccessAuthWarn and Finder selected .env", () => {
    const mk = (val: string) =>
      outlineOf({ elements: [{ element_index: 1, role: "AXTextArea", value: val }] }, undefined);
    expect(hasNew(mk(""), mk("second\nfirst"), "first\nsecond")).toBe(false);
    expect(hasNew(mk(""), mk("first\nsecond"), "first\nsecond")).toBe(true);
    expect(isSensitiveBlocked({ appId: "com.apple.accessibility.universalAccessAuthWarn" })).toBe(
      true,
    );
    expect(
      privateInside({ appId: "com.apple.finder", name: "Finder" }, [
        { role: "AXRow", label: ".env", selected: true },
      ]),
    ).toBeTruthy();
    expect(
      privateInside(
        { appId: "com.apple.finder", name: "Finder" },
        [{ role: "AXRow", label: ".env", selected: false }],
        [{ role: "AXStaticText", value: ".env" }],
      ),
    ).toBeTruthy();
  });

  it("blocks full_screen and computer_act when Finder previews or selects a private file", async () => {
    const { call, consent, of } = world({
      tools: {
        list_apps: () =>
          answer({ apps: [{ pid: 400, name: "Finder", bundle_id: "com.apple.finder" }] }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 41,
                pid: 400,
                app_name: "Finder",
                title: "project",
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 900, height: 600 },
              },
            ],
          }),
        get_window_state: () =>
          answer({
            snapshot_id: "s1",
            window_title: "project",
            elements: [{ element_index: 1, role: "AXRow", label: "credentials.json" }],
            observations: [{ role: "AXStaticText", value: "credentials.json" }],
          }),
        get_desktop_state: () => answer({}, "", { image: { mime: "image/png", data: "AAAA" } }),
      },
    });
    const ask = await call("computer_observe", { full_screen: true });
    expect(ask.status).toBe("consent_required");
    if (ask.status === "consent_required") consent.respond(ask.requestId, "once");
    const shot = await call("computer_observe", { full_screen: true });
    expect(shot.status).toBe("blocked");
    expect(of("get_desktop_state")).toEqual([]);

    const act = await call("computer_act", {
      window_id: 41,
      steps: [{ tool: "press", key: "cmd+i" }],
    });
    expect(act.status).toBe("blocked");
    expect(of("run_steps")).toEqual([]);
  });

  it("uses live native window probes for blank windows, blocks mid-batch private title/tree changes, skips wait checks, and reads blank windows in one call", async () => {
    let title = "Blender";
    let probeTitle = "Blender";
    let probeDocument: string | undefined;
    let probeBlank = true;
    let probeCalls = 0;
    let elements: Array<Record<string, unknown>> = [];
    let screenshotError: { code: string } | undefined;
    let frame = 0;
    const { call, of } = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        windowState: async () => {
          probeCalls++;
          return {
            blank: probeBlank,
            documentKnown: true,
            cgTitle: probeTitle,
            axTitle: probeTitle,
            ...(probeDocument ? { document: probeDocument } : {}),
          };
        },
      },
      tools: {
        list_apps: () =>
          answer({
            apps: [{ pid: 500, name: "Blender", bundle_id: "org.blenderfoundation.blender" }],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 51,
                pid: 500,
                app_name: "Blender",
                title,
                layer: 0,
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 1200, height: 800 },
              },
            ],
          }),
        get_window_state: (args) =>
          answer(
            {
              snapshot_id: "s1",
              window_title: title,
              elements,
              ...(args.include_screenshot && screenshotError
                ? { screenshot_error: screenshotError }
                : {}),
            },
            "",
            args.include_screenshot && !screenshotError
              ? { image: { mime: "image/png", data: png(1200, 800, ++frame) } }
              : {},
          ),
      },
    });
    const checks = () => of("get_window_state").filter((a) => a.session === "vixi");
    const reads = () => of("get_window_state").filter((a) => a.session !== "vixi");

    // First observe discovers the window is blank (2 calls: tree, then picture).
    expect((await call("computer_observe", { app: "Blender" })).status).toBe("ok");
    const readsAfterFirst = reads().length;

    // Second observe knows the window is blank and fetches tree + screenshot in a SINGLE call.
    expect((await call("computer_observe", { app: "Blender" })).status).toBe("ok");
    expect(reads().length - readsAfterFirst).toBe(1);
    expect(reads().at(-1)?.include_screenshot).toBe(true);

    // Multi-step batch with waits and input uses the live native probe (not cua-driver checkWindow),
    // skips waits completely, and does 1 single post-act read (with screenshot).
    const checksBeforeAct = checks().length;
    const readsBeforeAct = reads().length;
    probeCalls = 0;
    const actRes = await call("computer_act", {
      window_id: 51,
      steps: [
        { tool: "click", x: 100, y: 100 },
        { tool: "wait", ms: 1 },
        { tool: "press", key: "g" },
        { tool: "wait", ms: 1 },
      ],
    });
    expect(actRes, JSON.stringify(actRes)).toMatchObject({ status: "ok" });
    // 2 step probes (click + press, skipping the 2 wait steps) + 1 parallel AXDocument probe during the final read.
    expect(probeCalls).toBe(3);
    expect(checks().length - checksBeforeAct).toBe(0);
    expect(reads().length - readsBeforeAct).toBe(1);

    // Blank-tree editor (e.g. Zed) retitling mid-batch to `.env` WITH explicit window_id is blocked
    // immediately after the click before cmd+a / cmd+c can run!
    let zedActing = false;
    let zedProbeCalls = 0;
    const zedWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        windowState: async () => {
          if (zedActing) zedProbeCalls++;
          // First act probe (before step 0 click): app.ts; second act probe (before step 1 cmd+a): click opened .env!
          const liveTitle = zedProbeCalls >= 2 ? "project — .env" : "project — app.ts";
          return { blank: true, documentKnown: true, cgTitle: liveTitle, axTitle: liveTitle };
        },
      },
      tools: {
        list_apps: () => answer({ apps: [{ pid: 600, name: "Zed", bundle_id: "dev.zed.Zed" }] }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 61,
                pid: 600,
                app_name: "Zed",
                title: "project — app.ts", // intentionally stale in list_windows
                layer: 0,
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 1200, height: 800 },
              },
            ],
          }),
        get_window_state: (args) =>
          answer(
            { snapshot_id: "s1", window_title: "project — app.ts", elements: [] },
            "",
            args.include_screenshot
              ? { image: { mime: "image/png", data: png(1200, 800, 1) } }
              : {},
          ),
      },
      press: async () => {
        throw new Error("must not send keys after window retitled to .env");
      },
    });
    expect((await zedWorld.call("computer_observe", { app: "Zed" })).status).toBe("ok");
    zedActing = true;
    const zedBlocked = await zedWorld.call("computer_act", {
      window_id: 61,
      steps: [
        { tool: "click", x: 100, y: 100 },
        { tool: "press", key: "cmd+a" },
        { tool: "press", key: "cmd+c" },
        { tool: "press", key: "cmd+w" },
      ],
    });
    expect(zedBlocked.status).toBe("blocked");
    expect(zedWorld.byHand).toHaveLength(1); // only step 0 click ran; cmd+a/c/w were all blocked

    // If a blank window gains AX controls mid-batch (probe.blank = false), fall back fail-closed to cua-driver checkWindow.
    probeBlank = false;
    elements = [{ element_index: 1, role: "AXRadioButton", label: ".env", value: "1" }];
    const checksBeforeFallback = checks().length;
    const fallbackBlocked = await call("computer_act", {
      window_id: 51,
      steps: [{ tool: "click", x: 100, y: 100 }],
    });
    expect(fallbackBlocked.status).toBe("blocked");
    expect(checks().length - checksBeforeFallback).toBe(1);

    // Optimistic screenshot on a previously-blank window that now has a structured tree does not fail on surface_identity_unproven.
    probeBlank = false;
    elements = [{ element_index: 1, role: "AXButton", label: "Render" }];
    screenshotError = { code: "surface_identity_unproven" };
    const structuredObs = await call("computer_observe", { app: "Blender" });
    expect(structuredObs.status).toBe("ok");
    if (structuredObs.status === "ok") {
      expect((structuredObs.result as { screenshots?: unknown }).screenshots).toBeUndefined();
    }
    // Explicit screenshot: true still fails closed on surface_identity_unproven.
    const explicitShot = await call("computer_observe", { app: "Blender", screenshot: true });
    expect(explicitShot.status).toBe("error");
    screenshotError = undefined;

    // Structured windows still check every non-wait step via cua-driver and skip wait steps.
    const checksBeforeStructured = checks().length;
    expect(
      (
        await call("computer_act", {
          window_id: 51,
          steps: [
            { tool: "wait", ms: 1 },
            { tool: "click", name: "Render" },
            { tool: "wait", ms: 1 },
          ],
        })
      ).status,
    ).toBe("ok");
    expect(checks().length - checksBeforeStructured).toBe(1);

    // A password field appearing after checkWindow (during cursor glide / before typesPassword) still triggers handoff.
    let checksSeen = 0;
    const pwWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        focus: async () => ({}),
      },
      tools: {
        get_window_state: (args) => {
          if (args.session === "vixi") checksSeen++;
          // First vixi check (checkWindow) sees no password; second vixi check (typesPassword right before typing) sees one!
          const els =
            checksSeen >= 2
              ? [
                  {
                    element_index: 1,
                    role: "AXTextField",
                    subrole: "AXSecureTextField",
                    label: "Password",
                    frame: null,
                  },
                ]
              : [{ element_index: 1, role: "AXButton", label: "Continue" }];
          return answer({ snapshot_id: "s1", elements: els });
        },
      },
    });
    const pwRes = await pwWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "type", text: "hunter2" }],
    });
    expect(pwRes.status).toBe("handoff");
    expect(pwWorld.of("run_steps")).toEqual([]);
  });

  it("avoids redundant focus RPCs on blank windows, rechecks privacy on rewrites, and revalidates foreground on raise", async () => {
    let focusCalls = 0;
    const blankWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        focus: async () => {
          focusCalls++;
          return {};
        },
        windowState: async () => ({
          blank: true,
          documentKnown: true,
          cgTitle: "Blender",
          axTitle: "Blender",
        }),
      },
      tools: {
        list_apps: () =>
          answer({
            apps: [{ pid: 500, name: "Blender", bundle_id: "org.blenderfoundation.blender" }],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 51,
                pid: 500,
                app_name: "Blender",
                title: "Blender",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 1200, height: 800 },
              },
            ],
          }),
        get_window_state: (args) =>
          answer(
            { snapshot_id: "s1", window_title: "Blender", elements: [] },
            "",
            args.include_screenshot
              ? { image: { mime: "image/png", data: png(1200, 800, 1) } }
              : {},
          ),
      },
    });
    expect((await blankWorld.call("computer_observe", { app: "Blender" })).status).toBe("ok");
    focusCalls = 0;
    // Non-text press steps on a blank window skip decorative focus() in message() completely (0 calls).
    expect(
      (
        await blankWorld.call("computer_act", {
          window_id: 51,
          steps: [
            { tool: "press", key: "return" },
            { tool: "press", key: "escape" },
          ],
        })
      ).status,
    ).toBe("ok");
    expect(focusCalls).toBe(0);
    // Character press steps only call focus() inside typesPassword() (1 per key, not 2).
    expect(
      (
        await blankWorld.call("computer_act", {
          window_id: 51,
          steps: [
            { tool: "press", key: "g" },
            { tool: "press", key: "x" },
          ],
        })
      ).status,
    ).toBe("ok");
    expect(focusCalls).toBe(2);

    // A non-blank probe reporting a private cgTitle still blocks immediately even if the driver returns a benign title.
    let probeReturnsUndefined = false;
    let probeTitle = "Blender";
    const probeTitleWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        windowState: async () =>
          probeReturnsUndefined
            ? undefined
            : { blank: false, documentKnown: true, cgTitle: probeTitle },
      },
      tools: {
        list_apps: () =>
          answer({
            apps: [{ pid: 500, name: "Blender", bundle_id: "org.blenderfoundation.blender" }],
          }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 51,
                pid: 500,
                app_name: "Blender",
                title: "Blender",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 1200, height: 800 },
              },
            ],
          }),
        get_window_state: (args) =>
          answer(
            {
              snapshot_id: "s1",
              window_title: probeReturnsUndefined ? ".env" : "Blender",
              elements: [],
            },
            "",
            args.include_screenshot
              ? { image: { mime: "image/png", data: png(1200, 800, 3) } }
              : {},
          ),
      },
    });
    expect((await probeTitleWorld.call("computer_observe", { app: "Blender" })).status).toBe("ok");
    probeTitle = ".env";
    const nonBlankBlocked = await probeTitleWorld.call("computer_act", {
      window_id: 51,
      steps: [{ tool: "click", x: 100, y: 100 }],
    });
    expect(nonBlankBlocked.status).toBe("blocked");
    expect(probeTitleWorld.byHand).toEqual([]);
    expect(probeTitleWorld.of("run_steps")).toEqual([]);

    // When windowState returns undefined (e.g. older helper or timeout), checkBeforeStep falls back to cua-driver and blocks.
    probeReturnsUndefined = true;
    const undefBlocked = await probeTitleWorld.call("computer_act", {
      window_id: 51,
      steps: [{ tool: "click", x: 100, y: 100 }],
    });
    expect(undefBlocked.status).toBe("blocked");
    expect(probeTitleWorld.byHand).toEqual([]);
    expect(probeTitleWorld.of("run_steps")).toEqual([]);

    // Document switching to `.env` during pixel-to-cell lookup is rechecked and blocks with 0 run_steps dispatched.
    const box = { element_index: 9, role: "AXComboBox", label: "Name Box", value: "A1" };
    let sheetDoc = "budget.ods";
    const sheetWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        focus: async () => ({ password: false, here: true, cell: true, at: { x: 75, y: 70 } }),
        cellAt: async () => {
          sheetDoc = ".env";
          return "B4";
        },
      },
      tools: {
        get_window_state: () =>
          answer({ snapshot_id: "s1", window_title: sheetDoc, elements: [box] }, "", {
            image: { mime: "image/png", data: png(1200, 800, 2) },
          }),
      },
    });
    expect(
      (await sheetWorld.call("computer_observe", { app: "Notes", screenshot: true })).status,
    ).toBe("ok");
    const cellBlocked = await sheetWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "click", x: 150, y: 140 }],
    });
    expect(cellBlocked.status).toBe("blocked");
    expect(sheetWorld.of("run_steps")).toEqual([]);

    // Desk.raise() refreshes windows for a newly-opened layer>0 sheet, and rejects if frontmost switched during refresh.
    const runRaiseCase = async (switchAwayDuringRefresh: boolean) => {
      let frontApp = { pid: 200, windowId: 21 };
      let sheetVisible = false;
      let refreshCount = 0;
      const w = world({
        engine: {
          foreground: {
            frontmost: async () => frontApp,
            idleMs: async () => 5000,
          },
        },
        tools: {
          list_windows: () => {
            if (sheetVisible) {
              refreshCount++;
              if (switchAwayDuringRefresh) frontApp = { pid: 200, windowId: 21 };
            }
            return answer({
              windows: [
                {
                  window_id: 11,
                  pid: 100,
                  app_name: "Notes",
                  title: "Notes",
                  layer: 0,
                  is_on_screen: true,
                  bounds: { x: 0, y: 0, width: 600, height: 400 },
                },
                ...(sheetVisible
                  ? [
                      {
                        window_id: 12,
                        pid: 100,
                        app_name: "Notes",
                        title: "Sheet",
                        layer: 3,
                        is_on_screen: true,
                        bounds: { x: 10, y: 10, width: 300, height: 200 },
                      },
                    ]
                  : []),
              ],
            });
          },
          bring_to_front: () => {
            sheetVisible = true;
            frontApp = { pid: 100, windowId: 12 };
            return answer({ ok: true });
          },
          run_steps: (args) =>
            args.foreground_fallback
              ? answer({ steps: [{ ok: true }] })
              : answer({
                  steps: [{ ok: false, code: "background_unavailable", message: "needs front" }],
                }),
        },
      });
      await w.call("computer_observe", { app: "Notes" });
      const res = await w.call("computer_act", {
        app: "Notes",
        steps: [{ tool: "click", name: "Save" }],
      });
      return { res, w, refreshCount };
    };

    const switched = await runRaiseCase(true);
    expect(switched.w.of("bring_to_front").filter((a) => a.window_id === 11)).toHaveLength(1);
    expect(switched.refreshCount).toBeGreaterThanOrEqual(1);
    expect(switched.w.of("run_steps").filter((a) => a.foreground_fallback)).toHaveLength(0);
    expect(switched.res).toMatchObject({ status: "error" });
    expect("message" in switched.res ? switched.res.message : "").toContain(
      "did not come to the front",
    );

    const stayed = await runRaiseCase(false);
    expect(stayed.w.of("bring_to_front").filter((a) => a.window_id === 11)).toHaveLength(1);
    expect(stayed.refreshCount).toBeGreaterThanOrEqual(1);
    // raise() accepted the refreshed layer>0 sheet, and strict checkKeyboard() still refused sending foreground input to window 11.
    expect(stayed.w.of("run_steps").filter((a) => a.foreground_fallback)).toHaveLength(0);
    expect(stayed.res).toMatchObject({ status: "error", code: "user_active" });
  });

  it("uses direct foreground delivery for clear pixel clicks, honors occluders and failure rules, and checks AXDocument & structured probes", async () => {
    const calcApp = {
      pid: 700,
      name: "LibreOffice",
      bundle_id: "org.libreoffice.script",
    };
    const calcWin = {
      window_id: 71,
      pid: 700,
      app_name: "LibreOffice",
      title: "budget.ods — LibreOffice Calc",
      layer: 0,
      is_on_screen: true,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
    };
    const cellEl = { element_index: 1, role: "AXTextField", label: "B2", value: "10" };

    // 1. Clear coverAt skips bring_to_front and sends delivery_mode: "foreground" directly.
    let coverClear = true;
    let coverClearAfterRaise = true;
    let directFailure: string | undefined;
    let probeResult = {
      blank: false,
      complete: true,
      documentKnown: true,
      cgTitle: "budget.ods — LibreOffice Calc",
      axTitle: "budget.ods — LibreOffice Calc",
      document: "file:///Users/test/budget.ods",
      elements: [] as Array<Record<string, unknown>>,
    };
    let front: { pid: number; windowId: number } = { pid: 999, windowId: 99 };
    const w = world({
      engine: {
        foreground: {
          idleMs: async () => 5000,
          frontmost: async () => front,
          restore: async (to) => {
            front = { pid: to.pid!, windowId: to.windowId! };
          },
          letForward: async () => ({ isOver: false, end: async () => undefined }),
          wait: async () => undefined,
        },
        coverAt: async (args) => (args.anyAbove ? coverClearAfterRaise : coverClear),
        windowState: async () => probeResult,
      },
      tools: {
        list_apps: () => answer({ apps: [calcApp] }),
        list_windows: () => answer({ windows: [calcWin] }),
        bring_to_front: () => {
          front = { pid: 700, windowId: 71 };
          // Real cua-driver 0.84.1 returns observed.occluding_window (no bounds) when Vixi's own overlay is above.
          return answer({
            ok: true,
            exact_window_effect: { unobstructed: false },
            observed: { occluding_window: { pid: 42, window_id: 999 } },
          });
        },
        get_window_state: (args) =>
          answer(
            {
              snapshot_id: "s1",
              window_title: "budget.ods — LibreOffice Calc",
              elements: [cellEl],
            },
            "",
            args.include_screenshot
              ? { image: { mime: "image/png", data: png(1200, 800, 1) } }
              : {},
          ),
        run_steps: (args) => {
          const steps = (args.steps as Array<{ args?: Record<string, unknown> }>) ?? [];
          const mode = steps[0]?.args?.delivery_mode;
          if (mode === "foreground") {
            if (directFailure) {
              return answer({
                steps: [{ ok: false, code: "foreground_failed", message: directFailure }],
              });
            }
            return answer({ steps: [{ ok: true }] });
          }
          if (args.foreground_fallback) return answer({ steps: [{ ok: true }] });
          return answer({
            steps: [{ ok: false, code: "background_unavailable", message: "needs front" }],
          });
        },
      },
    });
    expect(
      (await w.call("computer_observe", { app: "LibreOffice", screenshot: true })).status,
    ).toBe("ok");
    const checksBefore = w.of("get_window_state").filter((a) => a.session === "vixi").length;
    const clearRes = await w.call("computer_act", {
      window_id: 71,
      steps: [{ tool: "click", x: 300, y: 200 }],
    });
    expect(clearRes, JSON.stringify(clearRes)).toMatchObject({ status: "ok" });
    // Skipped bring_to_front completely AND skipped full get_window_state privacy check via structured complete probe.
    expect(w.of("bring_to_front")).toHaveLength(0);
    expect(w.of("get_window_state").filter((a) => a.session === "vixi").length - checksBefore).toBe(
      0,
    );
    const directCalls = w
      .of("run_steps")
      .filter(
        (a) =>
          ((a.steps as Array<{ args?: Record<string, unknown> }>)?.[0]?.args?.delivery_mode ??
            "") === "foreground",
      );
    expect(directCalls).toHaveLength(1);

    // 2. "did not confirm the prior foreground window" NEVER retries (no double click!).
    const runsBefore = w.of("run_steps").length;
    directFailure = "did not confirm the prior foreground window";
    const noRetryRes = await w.call("computer_act", {
      window_id: 71,
      steps: [{ tool: "click", x: 300, y: 200 }],
    });
    expect(noRetryRes.status).toBe("error");
    expect(w.of("bring_to_front")).toHaveLength(0);
    // Exactly 2 run_steps: 1 background attempt + 1 direct foreground attempt, NO retry after ambiguous restore failure.
    expect(w.of("run_steps").length - runsBefore).toBe(2);

    // 3. "exact target window did not become focused" (nothing sent) falls back once to raise().
    directFailure = "exact target window did not become focused";
    const fallbackRes = await w.call("computer_act", {
      window_id: 71,
      steps: [{ tool: "click", x: 300, y: 200 }],
    });
    expect(fallbackRes).toMatchObject({ status: "ok" });
    expect(w.of("bring_to_front")).toHaveLength(1);

    // 4. Covered point (coverAt=false) and still covered after raise (coverAt anyAbove=true returns false) returns COVERED.
    directFailure = undefined;
    coverClear = false;
    coverClearAfterRaise = false;
    const runsBeforeOccluded = w.of("run_steps").length;
    const occludedRes = await w.call("computer_act", {
      window_id: 71,
      steps: [{ tool: "click", x: 300, y: 200 }],
    });
    expect(occludedRes).toMatchObject({ status: "error" });
    expect("message" in occludedRes ? occludedRes.message : "").toContain(
      "did not come to the front",
    );
    // Only the initial background attempt ran; no foreground click was sent after post-raise coverAt refusal.
    expect(w.of("run_steps").length - runsBeforeOccluded).toBe(1);

    // 4b. When Vixi's own overlay made cua-driver report unobstructed:false, post-raise native coverAt(anyAbove:true)=true succeeds!
    coverClearAfterRaise = true;
    const overlayAllowedRes = await w.call("computer_act", {
      window_id: 71,
      steps: [{ tool: "click", x: 300, y: 200 }],
    });
    expect(overlayAllowedRes).toMatchObject({ status: "ok" });

    // 5. Full read blocks `~/.kube/config` titled just "config" via parallel native AXDocument probe.
    const kubeWorld = world({
      engine: {
        windowState: async () => ({
          blank: false,
          complete: false,
          documentKnown: true,
          cgTitle: "config",
          axTitle: "config",
          document: "file:///Users/test/.kube/config",
        }),
      },
      tools: {
        list_apps: () =>
          answer({ apps: [{ pid: 800, name: "TextEdit", bundle_id: "com.apple.TextEdit" }] }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 81,
                pid: 800,
                app_name: "TextEdit",
                title: "config",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 800, height: 600 },
              },
            ],
          }),
        get_window_state: () => answer({ snapshot_id: "s1", window_title: "config", elements: [] }),
      },
    });
    expect((await kubeWorld.call("computer_observe", { app: "TextEdit" })).status).toBe("blocked");

    // 6. Structured probe with private tab in `elements` blocks immediately before input.
    coverClear = true;
    probeResult = {
      blank: false,
      complete: true,
      documentKnown: true,
      cgTitle: "workspace",
      axTitle: "workspace",
      document: "",
      elements: [{ role: "AXTab", title: ".env", selected: true }],
    };
    const runsBeforePrivateTab = w.of("run_steps").length;
    const tabBlocked = await w.call("computer_act", {
      window_id: 71,
      steps: [{ tool: "click", x: 300, y: 200 }],
    });
    expect(tabBlocked.status).toBe("blocked");
    expect(w.of("run_steps").length - runsBeforePrivateTab).toBe(0);
  });

  it("enforces fail-closed AXDocument verification, abort propagation, spansFields password guard, token enforcement, and leaveObject pid", async () => {
    // 1. AXDocument unverified (documentKnown: false) retries once and fails closed if still unverified; succeeds if retry verifies.
    let probeAttempt = 0;
    let retryResult: { blank: boolean; documentKnown: boolean; document?: string } = {
      blank: false,
      documentKnown: false,
    };
    const docWorld = world({
      engine: {
        windowState: async () => {
          probeAttempt++;
          return probeAttempt % 2 === 1 ? { blank: false, documentKnown: false } : retryResult;
        },
      },
      tools: {
        get_window_state: () => answer({ snapshot_id: "s1", window_title: "config", elements: [] }),
      },
    });
    const unverified = await docWorld.call("computer_observe", { app: "Notes" });
    expect(unverified).toMatchObject({ status: "error", code: "driver_error" });
    expect(probeAttempt).toBe(2);

    // Retry returning a private AXDocument blocks immediately.
    retryResult = {
      blank: false,
      documentKnown: true,
      document: "file:///Users/test/.kube/config",
    };
    const retryBlocked = await docWorld.call("computer_observe", { app: "Notes" });
    expect(retryBlocked.status).toBe("blocked");

    // Letters app (Mail) also fails closed if AXDocument cannot be verified after retry.
    const mailWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        windowState: async () => ({ blank: false, documentKnown: false }),
      },
      tools: {
        list_apps: () =>
          answer({ apps: [{ pid: 810, name: "Mail", bundle_id: "com.apple.mail" }] }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 811,
                pid: 810,
                app_name: "Mail",
                title: "Inbox",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 800, height: 600 },
              },
            ],
          }),
        get_window_state: () => answer({ snapshot_id: "s1", window_title: "Inbox", elements: [] }),
      },
    });
    const firstMail = await mailWorld.call("computer_act", {
      window_id: 811,
      steps: [{ tool: "press", key: "j" }],
    });
    expect(firstMail.status).toBe("consent_required");
    if (firstMail.status === "consent_required") {
      mailWorld.consent.respond(firstMail.requestId, "session");
    }
    const mailAct = await mailWorld.call("computer_act", {
      window_id: 811,
      steps: [{ tool: "press", key: "j" }],
    });
    expect(mailAct).toMatchObject({ status: "error", code: "driver_error" });
    expect(mailWorld.of("run_steps")).toHaveLength(0);

    // 2. Abort (Stop) during parallel windowState probe is never swallowed (no screenshot returned after Stop).
    const abortWorld = world({
      engine: {
        windowState: async (_win, signal) => {
          abortWorld.engine.stop("t1");
          signal?.throwIfAborted();
          throw new Error("aborted");
        },
      },
      tools: {
        get_window_state: () =>
          answer({ snapshot_id: "s1", window_title: "Notes", elements: [] }, "", {
            image: { mime: "image/png", data: png(800, 600, 1) },
          }),
      },
    });
    const aborted = await abortWorld.call("computer_observe", { app: "Notes", screenshot: true });
    expect(aborted).toMatchObject({ status: "error", code: "stopped" });
    expect("result" in aborted).toBe(false);

    // 3. spansFields (`type` with tab) refuses when focus reports password: true even if cell: true.
    const tabPwWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        focus: async () => ({ password: true, here: true, cell: true }),
      },
      tools: {
        get_window_state: () => answer({ snapshot_id: "s1", window_title: "Notes", elements: [] }),
      },
    });
    expect((await tabPwWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const tabPwRes = await tabPwWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "type", text: "secret\tmore" }],
    });
    expect(tabPwRes.status).toBe("handoff");
    expect(tabPwWorld.of("run_steps")).toHaveLength(0);
    expect(tabPwWorld.byHand).toHaveLength(0);

    // 4. Truncated password-scan fallback fails closed with password_field.
    const truncPwWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        focus: async () => ({}),
      },
      tools: {
        get_window_state: (args) =>
          answer({
            snapshot_id: "s1",
            window_title: "Notes",
            elements: [{ element_index: 1, role: "AXTextField", label: "Note" }],
            ...(args.max_elements === 2000 ? { elements_truncated: true } : {}),
          }),
      },
    });
    expect((await truncPwWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const truncRes = await truncPwWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "type", text: "hello" }],
    });
    expect(truncRes.status).toBe("handoff");
    expect(truncPwWorld.of("run_steps")).toHaveLength(0);

    // 5. Named keyboard step whose observation has no snapshot_id (no live element_token) refuses instead of typing untargeted.
    const noTokenWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        focus: async () => ({ password: false, here: true }),
      },
      tools: {
        get_window_state: () =>
          answer({
            window_title: "Notes",
            elements: [{ element_index: 1, role: "AXTextField", label: "Title" }],
          }),
      },
    });
    expect((await noTokenWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const noTokenRes = await noTokenWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "type", name: "Title", text: "abc" }],
    });
    expect(noTokenRes).toMatchObject({ status: "error", code: "stale_observation" });
    expect(noTokenWorld.of("run_steps")).toHaveLength(0);

    // 6. leaveObject passes window.pid to pen.press.
    const cell = {
      element_index: 10,
      role: "AXCell",
      label: "B2",
      frame: { x: 200, y: 160, w: 50, h: 20 },
    };
    const box = {
      element_index: 9,
      role: "AXComboBox",
      label: "Name Box",
      value: "A1",
      frame: { x: 100, y: 60, w: 80, h: 20 },
    };
    const pressedPids: Array<number | undefined> = [];
    let chartFocus: { password?: boolean; at?: { x: number; y: number } } = {};
    const chartWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        focus: async () => chartFocus,
        pen: {
          draw: async () => undefined,
          click: async () => undefined,
          press: async (_windowId, { keys }, _signal, expectedPid) => {
            pressedPids.push(expectedPid);
            if (keys[0]?.key === "f6") chartFocus = { at: { x: 40, y: 20 }, password: false };
            else chartFocus = keys[0]?.key === "escape" ? { password: false } : {};
          },
        },
      },
      tools: {
        get_window_state: () =>
          answer({
            snapshot_id: "s1",
            window_title: "budget.ods",
            elements: [cell, box],
          }),
      },
    });
    expect((await chartWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    expect(
      (
        await chartWorld.call("computer_act", {
          app: "Notes",
          steps: [{ tool: "click", ref: "B2" }],
        })
      ).status,
    ).toBe("ok");
    expect(pressedPids.length).toBeGreaterThanOrEqual(3);
    expect(pressedPids.every((pid) => pid === 100)).toBe(true);
  });

  it("serializes same-thread computer_act calls, reports partial/unverified progress, checks drag drop-points, and enforces RC10 guards", async () => {
    // 1. Parallel computer_act calls from the same thread run strictly sequentially (no interleaving).
    const order: string[] = [];
    const seqWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
      },
      tools: {
        run_steps: async (args) => {
          const steps = (args.steps as Array<{ args?: { text?: string } }>) ?? [];
          const label = steps[0]?.args?.text ?? "?";
          order.push(label);
          await new Promise((r) => setTimeout(r, 15));
          return answer({ steps: [{ ok: true }] });
        },
      },
    });
    expect((await seqWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const [resA, resB] = await Promise.all([
      seqWorld.call("computer_act", {
        app: "Notes",
        steps: [
          { tool: "type", text: "A1" },
          { tool: "type", text: "A2" },
        ],
      }),
      seqWorld.call("computer_act", {
        app: "Notes",
        steps: [
          { tool: "type", text: "B1" },
          { tool: "type", text: "B2" },
        ],
      }),
    ]);
    expect(resA.status).toBe("ok");
    expect(resB.status).toBe("ok");
    expect(order).toEqual(["A1", "A2", "B1", "B2"]);

    // Queued same-thread computer_act aborts immediately on cancel, AND a third call C still waits for A to finish.
    let releaseFirst!: () => void;
    const gateLog: string[] = [];
    const gateWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
      },
      tools: {
        run_steps: (args) => {
          const steps = (args.steps as Array<{ args?: { text?: string } }>) ?? [];
          const label = steps[0]?.args?.text ?? "A";
          gateLog.push(`start:${label}`);
          if (label === "A") {
            return new Promise((resolve) => {
              releaseFirst = () => {
                gateLog.push("end:A");
                resolve(answer({ steps: [{ ok: true }] }));
              };
            });
          }
          gateLog.push(`end:${label}`);
          return answer({ steps: [{ ok: true }] });
        },
      },
    });
    expect((await gateWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const p1 = gateWorld.engine.call(
      "computer_act",
      { app: "Notes", steps: [{ tool: "type", text: "A" }] },
      { threadId: "t-queue", autoApprove: true },
      "c1",
    );
    await new Promise((r) => setTimeout(r, 15));
    const p2 = gateWorld.engine.call(
      "computer_act",
      { app: "Notes", steps: [{ tool: "type", text: "B" }] },
      { threadId: "t-queue", autoApprove: true },
      "c2",
    );
    await new Promise((r) => setTimeout(r, 5));
    gateWorld.engine.cancel("t-queue", "c2");
    const cancelledRes = await p2;
    expect(cancelledRes).toMatchObject({ status: "error", code: "stopped" });
    // Send a third call C while A is still running; C must NOT start before A finishes!
    const p3 = gateWorld.engine.call(
      "computer_act",
      { app: "Notes", steps: [{ tool: "type", text: "C" }] },
      { threadId: "t-queue", autoApprove: true },
      "c3",
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(gateLog).toEqual(["start:A"]);
    releaseFirst();
    expect((await p1).status).toBe("ok");
    expect((await p3).status).toBe("ok");
    expect(gateLog).toEqual(["start:A", "end:A", "start:C", "end:C"]);

    // 2. Structured completedCount, failedIndex, and unverified step reporting.
    let stepNum = 0;
    const progressWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
      },
      tools: {
        run_steps: () => {
          stepNum++;
          if (stepNum === 1) {
            return answer({
              steps: [
                { ok: true, message: "Sent, effect not verified: clicked", committed: "unproven" },
              ],
            });
          }
          return answer({
            steps: [{ ok: false, code: "action_failed", message: "boom" }],
          });
        },
      },
    });
    expect((await progressWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const failRes = await progressWorld.call("computer_act", {
      app: "Notes",
      steps: [
        { tool: "click", name: "Save" },
        { tool: "click", name: "Search" },
      ],
    });
    expect(failRes).toMatchObject({
      status: "error",
      completedCount: 1,
      failedIndex: 1,
      unverified: [0],
    });

    // Unverified ok step with unchanged window includes unverified + short note.
    const unvWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
      },
      tools: {
        run_steps: () =>
          answer({
            steps: [{ ok: true, message: "Sent, effect not verified: no readback" }],
          }),
      },
    });
    expect((await unvWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const unvOk = await unvWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "click", name: "Save" }],
    });
    expect(unvOk).toMatchObject({
      status: "ok",
      result: { unverified: [0], note: expect.stringContaining("without readback verification") },
    });

    // 3. Foreground drag checks BOTH start (x, y) and drop (to_x, to_y) points against coverAt.
    const checkedPts: Array<{ x: number; y: number }> = [];
    let front: { pid: number; windowId: number } = { pid: 999, windowId: 99 };
    const dragWorld = world({
      engine: {
        foreground: {
          idleMs: async () => 5000,
          frontmost: async () => front,
          restore: async (to) => {
            front = { pid: to.pid!, windowId: to.windowId! };
          },
          letForward: async () => ({ isOver: false, end: async () => undefined }),
          wait: async () => undefined,
        },
        coverAt: async ({ at }) => {
          checkedPts.push(at);
          // Start point (100,100) is clear; drop point (500,300) is covered!
          return at.x < 400;
        },
      },
      tools: {
        bring_to_front: () => {
          front = { pid: 100, windowId: 11 };
          return answer({ ok: true });
        },
        get_window_state: (args) =>
          answer(
            {
              snapshot_id: "s1",
              window_title: "Notes",
              elements: [{ element_index: 1, role: "AXButton", label: "Save" }],
            },
            "",
            args.include_screenshot ? { image: { mime: "image/png", data: png(600, 400, 1) } } : {},
          ),
        run_steps: (args) =>
          args.foreground_fallback
            ? answer({ steps: [{ ok: true }] })
            : answer({
                steps: [{ ok: false, code: "background_unavailable", message: "needs front" }],
              }),
      },
    });
    expect(
      (await dragWorld.call("computer_observe", { app: "Notes", screenshot: true })).status,
    ).toBe("ok");
    const dragRes = await dragWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "drag", x: 100, y: 100, to_x: 500, to_y: 300 }],
    });
    expect(dragRes).toMatchObject({ status: "error" });
    expect("message" in dragRes ? dragRes.message : "").toContain("did not come to the front");
    expect(checkedPts).toHaveLength(2);
    expect(dragWorld.of("run_steps").filter((a) => a.foreground_fallback)).toHaveLength(0);

    // 4. Expanded blocked apps (Enpass, NordPass, Keeper, loginwindow).
    for (const app of [
      { appId: "in.sinew.Enpass-Desktop", name: "Vault" },
      { appId: "com.nordsec.nordpass", name: "Vault" },
      { appId: "com.nordpass.macos.nordpass", name: "Vault" },
      { appId: "com.keepersecurity.passwordmanager", name: "Vault" },
      { appId: "com.callpod.keeper.mac", name: "Vault" },
      { appId: "com.apple.loginwindow", name: "System" },
    ]) {
      expect(isSensitiveBlocked(app)).toBe(true);
    }

    // 5. Missing screenshot on a blank window gives clear diagnostic instead of "use the picture".
    const noShotWorld = world({
      tools: {
        get_window_state: () =>
          answer({
            snapshot_id: "s1",
            window_title: "Canvas",
            elements: [],
            screenshot_error: { code: "capture_unavailable", reason: "window_minimized" },
          }),
      },
    });
    const noShot = await noShotWorld.call("computer_observe", { app: "Notes" });
    expect(noShot.status).toBe("ok");
    expect(screen(noShot)).toContain("no picture was returned (window_minimized)");
    expect(screen(noShot)).not.toContain("use the picture");

    const disabledShot = await noShotWorld.call("computer_observe", {
      app: "Notes",
      screenshot: false,
    });
    expect(disabledShot.status).toBe("ok");
    expect(screen(disabledShot)).toContain("screenshot disabled");
    expect(screen(disabledShot)).not.toContain("use the picture");

    // 6. Named Return press without live token and silent-app clicked() without live token both fail closed.
    const noTokPress = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        focus: async () => ({}),
      },
      tools: {
        get_window_state: () =>
          answer({
            window_title: "Notes",
            elements: [{ element_index: 1, role: "AXTextField", label: "Title" }],
          }),
      },
    });
    expect((await noTokPress.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const retRes = await noTokPress.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "press", name: "Title", key: "return" }],
    });
    expect(retRes).toMatchObject({ status: "error", code: "stale_observation" });
    expect(noTokPress.of("run_steps")).toHaveLength(0);
    expect(noTokPress.byHand).toHaveLength(0);

    // 7. Malformed truthy state.data.document (non-string/blank) still enforces documentKnown,
    //    and parentDocument on attached sheets blocks private parent files.
    const badDocWorld = world({
      engine: {
        windowState: async () => ({ blank: false, documentKnown: false }),
      },
      tools: {
        get_window_state: () =>
          answer({ snapshot_id: "s1", window_title: "Notes", document: "   ", elements: [] }),
      },
    });
    expect(await badDocWorld.call("computer_observe", { app: "Notes" })).toMatchObject({
      status: "error",
      code: "driver_error",
    });

    const sheetParentWorld = world({
      engine: {
        windowState: async () => ({
          blank: false,
          documentKnown: true,
          cgTitle: "Export",
          axTitle: "Export",
          parentDocument: "file:///Users/test/.kube/config",
        }),
      },
      tools: {
        get_window_state: () => answer({ snapshot_id: "s1", window_title: "Export", elements: [] }),
      },
    });
    expect((await sheetParentWorld.call("computer_observe", { app: "Notes" })).status).toBe(
      "blocked",
    );

    // 8. Mid-batch privacy block before step 1 (after step 0 succeeded) reports completedCount: 1, failedIndex: 1.
    let midTitle = "Notes";
    let midStep = 0;
    const midBlockWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        windowState: async () => ({
          blank: false,
          complete: true,
          documentKnown: true,
          cgTitle: midTitle,
          axTitle: midTitle,
        }),
      },
      tools: {
        run_steps: () => {
          midStep++;
          if (midStep === 1) midTitle = ".env";
          return answer({ steps: [{ ok: true }] });
        },
      },
    });
    expect((await midBlockWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const midBlocked = await midBlockWorld.call("computer_act", {
      app: "Notes",
      steps: [
        { tool: "click", name: "Save" },
        { tool: "click", name: "Search" },
      ],
    });
    expect(midBlocked).toMatchObject({
      status: "blocked",
      completedCount: 1,
      failedIndex: 1,
    });

    // 9. Unknown documentKnown during structured checkBeforeStep performs strictly 2 probes (not 3).
    let observeDone = false;
    let structuredProbeCalls = 0;
    const twoProbeWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
        windowState: async () => {
          if (observeDone) structuredProbeCalls++;
          return {
            blank: false,
            complete: false,
            documentKnown: !observeDone,
            cgTitle: "Notes",
            axTitle: "Notes",
          };
        },
      },
    });
    expect((await twoProbeWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    observeDone = true;
    const twoProbeRes = await twoProbeWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "click", name: "Save" }],
    });
    expect(twoProbeRes).toMatchObject({ status: "error", code: "driver_error" });
    expect(structuredProbeCalls).toBe(2);

    // 10. Nonempty benign driver document still enforces native documentKnown verification (e.g. unresolved sheet parent).
    const driverDocWorld = world({
      engine: {
        windowState: async () => ({ blank: false, documentKnown: false }),
      },
      tools: {
        get_window_state: () =>
          answer({
            snapshot_id: "s1",
            window_title: "Export",
            document: "file:///tmp/safe.txt",
            elements: [],
          }),
      },
    });
    expect(await driverDocWorld.call("computer_observe", { app: "Notes" })).toMatchObject({
      status: "error",
      code: "driver_error",
    });

    // 11. Late list_windows throw after the final step completes reports completedCount without blaming the completed step as failedIndex.
    let failNextList = false;
    const lateThrowWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
      },
      tools: {
        list_windows: () => {
          if (failNextList) throw new Error("window list timeout");
          return answer({
            windows: [
              {
                window_id: 11,
                pid: 100,
                app_name: "Notes",
                title: "Notes",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 600, height: 400 },
              },
            ],
          });
        },
        run_steps: () => {
          failNextList = true;
          return answer({ steps: [{ ok: true }] });
        },
      },
    });
    expect((await lateThrowWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const lateRes = await lateThrowWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "click", name: "Save" }],
    });
    expect(lateRes).toMatchObject({ status: "error", code: "driver_error", completedCount: 1 });
    expect("failedIndex" in lateRes).toBe(false);

    // 12. Timeout on the second post-step list_windows (inside after().later()) never hides that the click succeeded.
    let postActLists = 0;
    let actStarted = false;
    const afterLaterWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
      },
      tools: {
        list_windows: () => {
          if (actStarted && ++postActLists >= 2) throw new Error("window list timeout");
          return answer({
            windows: [
              {
                window_id: 11,
                pid: 100,
                app_name: "Notes",
                title: "Notes",
                layer: 0,
                is_on_screen: true,
                bounds: { x: 0, y: 0, width: 600, height: 400 },
              },
            ],
          });
        },
        run_steps: () => {
          actStarted = true;
          return answer({ steps: [{ ok: true }] });
        },
      },
    });
    expect((await afterLaterWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const afterLaterRes = await afterLaterWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "click", name: "Save" }],
    });
    expect(afterLaterRes.status).toBe("ok");

    // 13. AX -25204 accepted as done because a dialog opened, followed by list_windows failure, never says "Step 1 (undefined)".
    let dialogOpen = false;
    let throwAfterDialog = false;
    const axDoneWorld = world({
      engine: {
        foreground: { frontmost: async () => ({ pid: 999, windowId: 99 }) },
      },
      tools: {
        list_windows: () => {
          if (throwAfterDialog) throw new Error("list failed");
          const wins = [
            {
              window_id: 11,
              pid: 100,
              app_name: "Notes",
              title: "Notes",
              layer: 0,
              is_on_screen: true,
              bounds: { x: 0, y: 0, width: 600, height: 400 },
            },
          ];
          if (dialogOpen) {
            throwAfterDialog = true;
            wins.push({
              window_id: 12,
              pid: 100,
              app_name: "Notes",
              title: "Save",
              layer: 0,
              is_on_screen: true,
              bounds: { x: 50, y: 50, width: 300, height: 200 },
            });
          }
          return answer({ windows: wins });
        },
        run_steps: () => {
          dialogOpen = true;
          return answer({
            steps: [
              {
                ok: false,
                code: "action_failed",
                message: "AXUIElementPerformAction(AXPress) returned -25204",
              },
            ],
          });
        },
      },
    });
    expect((await axDoneWorld.call("computer_observe", { app: "Notes" })).status).toBe("ok");
    const axDoneRes = await axDoneWorld.call("computer_act", {
      app: "Notes",
      steps: [{ tool: "click", name: "Save" }],
    });
    expect(axDoneRes).toMatchObject({ status: "error", code: "driver_error", completedCount: 1 });
    expect("failedIndex" in axDoneRes).toBe(false);
    expect("message" in axDoneRes ? axDoneRes.message : "").not.toContain("undefined");
  });
});
