// `vixi-computer serve`: one daemon per user, reachable only over a 0600 Unix socket (or named pipe).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { AppClient } from "./appClient.ts";
import { closeCalcBridges } from "./bridges/index.ts";
import { defaultSocketPath } from "./client.ts";
import { ConsentStore } from "./consent.ts";
import { SYSTEM } from "./desk.ts";
import { driverRoot } from "./driver/fetch.ts";
import {
  driverBinary,
  driverSocket,
  installMacApp,
  appSocket,
  onEnd,
  startMacApp,
  stopMacApp,
} from "./driver/macApp.ts";
import { McpStdioDriver, type Drivers } from "./driver/mcpStdio.ts";
import { ComputerEngine } from "./engine.ts";
import { Floats } from "./float.ts";
import { NativeOverlay, noOverlay } from "./overlay.ts";
import { computerHome, ensurePrivateDir } from "./paths.ts";
import { blockApps } from "./policy.ts";
import type { DaemonEvent, DaemonRequest, DaemonResponse } from "./protocol.ts";
import { DAEMON_PROTOCOL, VERSION } from "./version.ts";
import { hasLinuxHelper, LinuxHelperClient } from "./linuxHelper.ts";
import { hasWinHelper, WinHelperClient } from "./winHelper.ts";
import { systemLanguage } from "./words.ts";

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** With no agent connected for this long the daemon ends, and the driver, app and overlay with it. */
const IDLE_EXIT_MS = 10 * 60_000;
/** An agent that has done nothing for this long gets a new driver session when it goes on. */
const IDLE_SESSION_MS = 10 * 60_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take the single-instance lock with ownership token (`pid:nonce`), replacing only genuinely stale
 * locks and verifying ownership before unlinking on release.
 */
export function acquireLock(home = computerHome()): (() => void) | undefined {
  ensurePrivateDir(home);
  const lockPath = NodePath.join(home, "daemon.lock");
  const token = `${process.pid}:${NodeCrypto.randomBytes(8).toString("hex")}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      NodeFS.writeFileSync(lockPath, token, { flag: "wx", mode: 0o600 });
      return () => {
        try {
          if (NodeFS.readFileSync(lockPath, "utf8").trim() === token) {
            NodeFS.rmSync(lockPath, { force: true });
          }
        } catch {
          // Already removed.
        }
      };
    } catch {
      let content = "";
      try {
        content = NodeFS.readFileSync(lockPath, "utf8").trim();
      } catch {
        continue;
      }
      if (!content) {
        // Another starter may be mid-write; back off briefly, then remove a genuinely stale 0-byte lock.
        if (attempt < 2) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          continue;
        }
        try {
          if (NodeFS.readFileSync(lockPath, "utf8").trim() === "") {
            NodeFS.rmSync(lockPath, { force: true });
          }
        } catch {
          // Already replaced.
        }
        continue;
      }
      const holder = Number(content.split(":")[0]);
      if (Number.isInteger(holder) && holder > 0 && pidAlive(holder)) return undefined;
      try {
        // Re-check before removing stale lock so we never unlink a fresh replacement.
        if (NodeFS.readFileSync(lockPath, "utf8").trim() === content) {
          NodeFS.rmSync(lockPath, { force: true });
        }
      } catch {
        // Already replaced.
      }
    }
  }
  return undefined;
}

/** The apps the user has blocked: `{ "<app id>": ["<name>"] }`. A file that cannot be read stops the call. */
export function readBlocked(home = computerHome()): string[] {
  const path = NodePath.join(home, "blocked.json");
  if (!NodeFS.existsSync(path)) return [];
  try {
    const apps = Object.entries(JSON.parse(NodeFS.readFileSync(path, "utf8")));
    return apps.flatMap(([id, names]) => [id, ...(names as string[]).map(String)]);
  } catch {
    throw new Error(`${path} says which apps are blocked and cannot be read: mend or remove it`);
  }
}

async function startDriver(): Promise<McpStdioDriver> {
  const env = {
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
    CUA_DRIVER_RS_UPDATE_CHECK: "0",
    // Also apply the daemon's X11-only policy when started directly with serve.
    ...(process.platform === "linux" ? { CUA_DRIVER_RS_ENABLE_WAYLAND: undefined } : {}),
  };
  const own = process.env.VIXI_CUA_DRIVER;
  if (own) return McpStdioDriver.start({ command: own, env });
  const root = driverRoot();
  if (!root) throw new Error("cua-driver is not installed: run `vixi-computer setup`");
  if (process.platform !== "darwin") {
    const name = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
    return McpStdioDriver.start({ command: NodePath.join(root, name), env });
  }
  const app = await installMacApp(root);
  await startMacApp(app);
  const driver = await McpStdioDriver.start({
    command: driverBinary(app),
    // Embedded: with ours gone it must not start an app of its own, which has other permissions.
    args: ["mcp", "--legacy-mcp", "--embedded", "--socket", driverSocket()],
    env,
  });
  // The session outlives the app and only answers with errors then. Closed, the next call starts both again.
  const forget = onEnd(appSocket(), () => void driver.close());
  driver.onClose(forget);
  return driver;
}

/** Driver sessions, each started on first use and again after it has died. */
export function driverPool(
  start: () => Promise<McpStdioDriver> = startDriver,
  stop: () => Promise<void> = async () =>
    process.platform === "darwin" ? stopMacApp() : undefined,
): Drivers {
  const sessions = new Map<string, Promise<McpStdioDriver>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const others = new Set<Promise<unknown>>();
  let generation = 0;
  // The first session installs and starts the app; the others wait for it.
  let starting: Promise<unknown> = Promise.resolve();
  const open = (session: string) => {
    const driver = starting.then(start);
    starting = driver.catch(() => undefined);
    // Before anything is awaited, so that two calls at once share one driver.
    sessions.set(session, driver);
    return driver;
  };
  const get = async (session: string): Promise<McpStdioDriver> => {
    clearTimeout(timers.get(session));
    timers.set(session, setTimeout(() => void end(session, "done"), IDLE_SESSION_MS).unref());
    const gen = generation;
    const existing = sessions.get(session);
    const last = existing ?? open(session);
    try {
      const driver = await last;
      if (driver.alive) return driver;
    } catch (error) {
      // Only retry a cold start if another caller/restart replaced the session while we waited.
      if (!existing && generation === gen && sessions.get(session) === last) {
        sessions.delete(session);
        throw error;
      }
    }
    // Of several calls that find it dead, or after a restart, the first one starts another.
    const next = sessions.get(session);
    return next === undefined || next === last ? open(session) : next;
  };
  const end = async (session: string, when: "now" | "done") => {
    clearTimeout(timers.get(session));
    timers.delete(session);
    const ending = sessions.get(session);
    sessions.delete(session);
    const driver = await ending?.catch(() => undefined);
    if (when === "done") await driver?.idle();
    await driver?.close();
  };
  return {
    get,
    during: async (work) => {
      // Whoever has a session has the app running.
      await get(SYSTEM);
      const running = work();
      others.add(running);
      try {
        return await running;
      } finally {
        others.delete(running);
      }
    },
    get generation() {
      return generation;
    },
    restart: async (since) => {
      if (since === generation) {
        generation++;
        const old = [...sessions.keys()].map((session) => end(session, "done"));
        // New sessions wait for this, as they do for each other.
        starting = starting
          .then(() => Promise.allSettled([...old, ...others]))
          .then(stop)
          .catch(() => undefined);
      }
      await starting;
    },
    close: async (session) => {
      const ending = session === undefined ? [...sessions.keys()] : [session];
      await Promise.all(ending.map((name) => end(name, "now")));
    },
  };
}

export async function serve(socketPath = defaultSocketPath()): Promise<NodeNet.Server | undefined> {
  const home = computerHome();
  const release = acquireLock(home);
  if (!release) {
    process.stderr.write("vixi-computer: a daemon is already running\n");
    return undefined;
  }
  const connections = new Set<NodeNet.Socket>();
  const send = (socket: NodeNet.Socket, message: DaemonResponse | DaemonEvent) => {
    if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(message)}\n`);
  };
  const consent = new ConsentStore({
    device: NodeOS.hostname(),
    home,
    emit: (request) => {
      for (const socket of connections) send(socket, { event: "consent", request });
    },
  });
  const mac = process.platform === "darwin" && !process.env.VIXI_CUA_DRIVER;
  // Load user-blocked apps immediately so live streams cannot bypass blocked.json before the first tool.call.
  try {
    blockApps(readBlocked(home));
  } catch {
    // tool.call will still surface a malformed blocked.json error.
  }
  const language = await systemLanguage();
  const overlay =
    process.platform === "darwin" || process.platform === "win32" || process.platform === "linux"
      ? new NativeOverlay(language)
      : noOverlay;
  const drivers = driverPool();
  const app = mac ? new AppClient(appSocket()) : undefined;
  const win =
    process.platform === "win32" && !process.env.VIXI_CUA_DRIVER && hasWinHelper()
      ? new WinHelperClient()
      : undefined;
  const linuxNative =
    process.platform === "linux" && !process.env.VIXI_CUA_DRIVER && hasLinuxHelper()
      ? new LinuxHelperClient()
      : undefined;
  const native = app ?? win;
  const engine = new ComputerEngine({
    drivers,
    consent,
    overlay,
    words: language.words,
    ...(native
      ? {
          pen: native,
          focus: (window) => native.focus(window),
          windowState: (window, signal) => native.windowState(window, signal),
          coverAt: (window, signal) =>
            native.coverAt(
              {
                ...window,
                ...(overlay.pid === undefined ? {} : { ignorePid: overlay.pid }),
              },
              signal,
            ),
          makeKey: (window) => native.makeKey(window),
          cellAt: (window, at) => native.cellAt(window, at),
          holds: native,
          dock: native,
          onScreen: () => native.screen(),
          isLocked: () => native.isLocked(),
          // On Windows, enforce strict zero-cursor-steal / zero-keyboard-steal by default;
          // foreground SendInput escalation requires explicit VIXI_ALLOW_FOREGROUND=1 opt-in.
          ...(process.platform === "win32" && process.env.VIXI_ALLOW_FOREGROUND !== "1"
            ? { canForeground: false }
            : {}),
          foreground: {
            idleMs: async () => (await native.user()).idleMs,
            frontmost: async () => (await native.user()).front,
            restore: (front) => native.bringForward(front),
          },
        }
      : linuxNative
        ? {
            focus: (window) => linuxNative.focus(window),
            windowState: (window, signal) => linuxNative.windowState(window, signal),
            coverAt: (window, signal) =>
              linuxNative.coverAt(
                {
                  ...window,
                  ...(overlay.pid === undefined ? {} : { ignorePid: overlay.pid }),
                },
                signal,
              ),
            onScreen: () => linuxNative.screen(),
            isLocked: () => linuxNative.isLocked(),
            // Strict zero-interference on Linux by default (never steal cursor/keyboard).
            canForeground: false,
            foreground: {
              idleMs: async () => (await linuxNative.user()).idleMs,
              frontmost: async () => (await linuxNative.user()).front,
            },
          }
        : {
            // Without keyboard-isolation and focus-restoration safeguards, never fabricate idle or steal foreground.
            canForeground: false,
            ...(process.platform === "win32" ? { isLocked: async () => true } : {}),
          }),
    reloadBlocked: () => blockApps(readBlocked(home)),
    ...(native ? { camera: (request, signal) => native.look(request, signal) } : {}),
  });

  const floats = new Floats(overlay, (threadId, view) => engine.views.shown(threadId, view));

  let shuttingDown = false;
  let server: NodeNet.Server;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let lastRestartAt = 0;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(idle);
    engine.stream.stopAll();
    await Promise.race([
      engine.stop().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    overlay.close();
    win?.close();
    linuxNative?.close();
    closeCalcBridges();
    await Promise.race([
      drivers.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (mac) await stopMacApp();
    server.close();
    if (process.platform !== "win32") NodeFS.rmSync(socketPath, { force: true });
    release();
    // Last: to a client this is the sign that a new daemon can start.
    for (const socket of connections) socket.destroy();
    process.exit(0);
  };

  const exitWhenIdle = () => {
    clearTimeout(idle);
    if (connections.size === 0) idle = setTimeout(() => void shutdown(), IDLE_EXIT_MS);
  };

  const handle = async (
    socket: NodeNet.Socket,
    streams: Set<string>,
    threads: Set<string>,
    request: DaemonRequest,
    /** The client has gone. */
    left: AbortSignal,
  ): Promise<unknown> => {
    switch (request.method) {
      case "version":
        return { version: VERSION, protocol: DAEMON_PROTOCOL };
      case "health":
        return { computer: consent.device, version: VERSION, ...(await engine.health()) };
      case "tool.call":
        threads.add(request.params.caller.threadId);
        blockApps(readBlocked());
        return engine
          .call(
            request.params.name,
            request.params.args,
            request.params.caller,
            request.params.callId,
          )
          .then((outcome) => {
            // Once the person has given the permission only a new driver sees it (rate-limited to avoid tight loops).
            const missing = outcome.status === "setup_required" ? outcome.missing : [];
            if (
              missing.some((one) => one === "accessibility" || one === "screen_recording") &&
              Date.now() - lastRestartAt > 5000
            ) {
              lastRestartAt = Date.now();
              void drivers.restart(drivers.generation);
            }
            return outcome;
          });
      case "tool.cancel":
        engine.cancel(request.params.threadId, request.params.callId);
        return { ok: true };
      case "consent.list":
        return consent.list();
      case "consent.respond":
        return { ok: consent.respond(request.params.requestId, request.params.scope) };
      case "stop":
        return engine.stop(request.params?.threadId);
      case "stream.subscribe": {
        blockApps(readBlocked(home));
        const streamId: string = engine.stream.subscribe(
          request.params.windowId,
          {
            frame: (frame) => send(socket, { event: "frame", frame }),
            ended: () => {
              streams.delete(streamId);
              send(socket, { event: "stream.ended", streamId });
            },
          },
          request.params.maxFps,
        );
        streams.add(streamId);
        return { streamId };
      }
      case "stream.unsubscribe":
        if (!streams.has(request.params.streamId)) return { ok: false };
        streams.delete(request.params.streamId);
        engine.stream.unsubscribe(request.params.streamId);
        return { ok: true };
      case "stream.ack":
        if (!streams.has(request.params.streamId)) return { ok: false };
        engine.stream.ack(request.params.streamId, request.params.seq);
        return { ok: true };
      case "views.list":
        return engine.views.list(request.params.threadId);
      case "views.look": {
        const { threadId, view, seen, ms } = request.params;
        return engine.views.look(threadId, view, seen, Math.min(ms, 5000), left);
      }
      case "views.show":
        engine.views.show(request.params.threadId, request.params.view);
        return { ok: true };
      case "float":
        threads.add(request.params.threadId);
        return floats.say(request.params);
      case "audit.tail":
        return consent.tailAudit(request.params?.limit);
      case "grants.list":
        return consent.listAlways();
      case "grants.revoke":
        return { revoked: consent.revoke(request.params.appIds) };
      case "shutdown":
        setImmediate(() => void shutdown());
        return { ok: true };
      default:
        throw new Error(`unknown method ${(request as { method: string }).method}`);
    }
  };

  server = NodeNet.createServer((socket) => {
    connections.add(socket);
    clearTimeout(idle);
    const streams = new Set<string>();
    const threads = new Set<string>();
    const leaving = new AbortController();
    let buffer = "";
    let bufferBytes = 0;
    let searchFrom = 0;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      bufferBytes += Buffer.byteLength(chunk, "utf8");
      if (bufferBytes > MAX_REQUEST_BYTES) {
        buffer = "";
        bufferBytes = 0;
        searchFrom = 0;
        socket.destroy();
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf("\n", searchFrom)) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        bufferBytes -= Buffer.byteLength(line, "utf8") + 1;
        searchFrom = 0;
        // A daemon on its way out takes nothing new: its clients see the connection close, and start the next one.
        if (!line.trim() || shuttingDown) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          typeof (parsed as { id?: unknown }).id !== "number" ||
          typeof (parsed as { method?: unknown }).method !== "string"
        ) {
          continue;
        }
        const request = parsed as DaemonRequest;
        handle(socket, streams, threads, request, leaving.signal).then(
          (result) => send(socket, { id: request.id, ok: true, result }),
          (error: unknown) =>
            send(socket, {
              id: request.id,
              ok: false,
              error: {
                code: "internal",
                message: error instanceof Error ? error.message : String(error),
              },
            }),
        );
      }
      searchFrom = buffer.length;
    });
    socket.on("close", () => {
      connections.delete(socket);
      leaving.abort();
      for (const id of streams) engine.stream.unsubscribe(id);
      streams.clear();
      for (const threadId of threads) {
        floats.end(threadId);
        void engine.stop(threadId).catch(() => undefined);
      }
      threads.clear();
      exitWhenIdle();
    });
    socket.on("error", () => socket.destroy());
  });

  if (process.platform !== "win32") {
    ensurePrivateDir(NodePath.dirname(socketPath));
    NodeFS.rmSync(socketPath, { force: true });
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
  } catch (error) {
    overlay.close();
    win?.close();
    linuxNative?.close();
    closeCalcBridges();
    release();
    throw error;
  }
  if (process.platform !== "win32") NodeFS.chmodSync(socketPath, 0o600);

  exitWhenIdle();
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  return server;
}
