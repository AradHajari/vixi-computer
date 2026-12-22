// `vixi-computer serve`: one daemon per user, reachable only over a 0600 Unix socket (or named pipe).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { defaultSocketPath } from "./client.ts";
import { ConsentStore } from "./consent.ts";
import { ensureMacDaemon, resolveDriverCommand } from "./driver/fetch.ts";
import { McpStdioDriver, type Driver } from "./driver/mcpStdio.ts";
import { ComputerEngine } from "./engine.ts";
import { NativeMacOverlay, noopOverlay } from "./overlay.ts";
import { computerHome, ensurePrivateDir } from "./paths.ts";
import type { DaemonEvent, DaemonRequest, DaemonResponse } from "./protocol.ts";

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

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
  for (let attempt = 0; attempt < 3; attempt++) {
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
        // Another starter may be mid-write; back off briefly rather than racing to delete.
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

/** A driver started on first use with serialized crash restarts (no concurrent spawn leaks). */
export function lazyDriver(): {
  get: () => Promise<Driver>;
  close: () => Promise<void>;
} {
  let active: McpStdioDriver | undefined;
  let starting: Promise<McpStdioDriver> | undefined;
  return {
    get: async () => {
      if (active?.alive) return active;
      if (starting) return starting;
      const cmd = resolveDriverCommand();
      if (!cmd)
        throw new Error(
          "Vixi Computer Use driver is not installed: run `vixi-computer fetch-driver`",
        );
      starting = ensureMacDaemon(cmd)
        .then(() => McpStdioDriver.start({ command: cmd.command, env: cmd.env }))
        .then((drv) => {
          active = drv;
          return drv;
        })
        .finally(() => {
          starting = undefined;
        });
      return starting;
    },
    close: async () => {
      const pending = starting;
      const current = active;
      starting = undefined;
      active = undefined;
      const resolved = current ?? (await pending?.catch(() => undefined));
      await resolved?.close();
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
  const overlay = process.platform === "darwin" ? new NativeMacOverlay() : noopOverlay();
  const driverHandle = lazyDriver();
  const engine = new ComputerEngine({ driver: driverHandle.get, consent, overlay });

  let shuttingDown = false;
  let server: NodeNet.Server;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    engine.stream.stopAll();
    await Promise.race([
      engine.stop().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    await driverHandle.close().catch(() => undefined);
    overlay.close();
    for (const socket of connections) socket.destroy();
    server.close();
    if (process.platform !== "win32") NodeFS.rmSync(socketPath, { force: true });
    release();
    process.exit(0);
  };

  const handle = async (
    socket: NodeNet.Socket,
    streams: Set<string>,
    threads: Set<string>,
    request: DaemonRequest,
  ): Promise<unknown> => {
    switch (request.method) {
      case "health":
        return engine.health();
      case "tool.call":
        if (request.params?.caller?.threadId) threads.add(request.params.caller.threadId);
        return engine.call(request.params.name, request.params.args, request.params.caller);
      case "consent.list":
        return consent.list();
      case "consent.respond":
        return { ok: consent.respond(request.params.requestId, request.params.scope) };
      case "stop":
        return engine.stop(request.params.threadId);
      case "stream.subscribe": {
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
      case "audit.tail":
        return consent.tailAudit(request.params.limit);
      case "grants.list":
        return consent.listAlways();
      case "grants.revoke":
        return { revoked: consent.revoke(request.params.appIds) };
      case "shutdown":
        setImmediate(() => void shutdown());
        return { ok: true };
    }
  };

  server = NodeNet.createServer((socket) => {
    connections.add(socket);
    const streams = new Set<string>();
    const threads = new Set<string>();
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_REQUEST_BYTES) {
        buffer = "";
        socket.destroy();
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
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
        handle(socket, streams, threads, request).then(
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
    });
    socket.on("close", () => {
      connections.delete(socket);
      for (const id of streams) engine.stream.unsubscribe(id);
      streams.clear();
      for (const threadId of threads) void engine.stop(threadId).catch(() => undefined);
      threads.clear();
    });
    socket.on("error", () => socket.destroy());
  });

  if (process.platform !== "win32") NodeFS.rmSync(socketPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  if (process.platform !== "win32") NodeFS.chmodSync(socketPath, 0o600);

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  return server;
}
