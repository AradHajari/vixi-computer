import { spawn } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = NodePath.join(ROOT, "dist/cli.mjs");

interface RpcClient {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): void;
  callTool(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{
    isError?: boolean;
    content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
  }>;
  close(): Promise<void>;
}

function startMcp(env: Record<string, string>): RpcClient {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message ?? "rpc error"));
        else entry.resolve(msg.result);
      }
    }
  });

  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  return {
    request,
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    async callTool(name, args = {}) {
      return (await request("tools/call", { name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
      };
    },
    async close() {
      child.stdin.end();
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          child.kill("SIGTERM");
          resolve();
        }, 2000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

function parseFirstJson(res: { content: Array<{ type: string; text?: string }> }) {
  const txt = res.content.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(txt) as Record<string, unknown>;
}

const isDarwin = process.platform === "darwin";

describe.skipIf(!isDarwin)(
  "vixi-computer real macOS E2E (background control, zero focus steal)",
  () => {
    let home: string;
    let mcp: RpcClient;

    beforeAll(async () => {
      home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vixi-computer-e2e-"));
      // Point at the already-installed branded driver so TCC permissions are honored without prompting.
      const defaultDriver = NodePath.join(
        NodeOS.homedir(),
        ".vixi-computer/driver/0.77.1/Vixi Computer Use.app/Contents/MacOS/cua-driver",
      );
      mcp = startMcp({
        VIXI_COMPUTER_HOME: home,
        ...(NodeFS.existsSync(defaultDriver) ? { VIXI_CUA_DRIVER: defaultDriver } : {}),
      });
      const init = (await mcp.request("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "e2e-test", version: "1.0.0" },
      })) as { serverInfo: { name: string }; instructions: string };
      expect(init.serverInfo.name).toBe("vixi-computer");
      expect(init.instructions.length).toBeGreaterThan(20);
      mcp.notify("notifications/initialized");
    });

    afterAll(async () => {
      await mcp.callTool("computer_session", { action: "stop" }).catch(() => undefined);
      // Stop the isolated test daemon cleanly.
      await new Promise<void>((resolve) => {
        const p = spawn(process.execPath, [CLI, "stop"], {
          env: { ...process.env, VIXI_COMPUTER_HOME: home },
          stdio: "ignore",
        });
        p.once("exit", () => resolve());
      });
      await mcp.close();
      NodeFS.rmSync(home, { recursive: true, force: true });
    });

    it("lists all 8 annotated tools without starting the daemon eagerly", async () => {
      const res = (await mcp.request("tools/list")) as {
        tools: Array<{ name: string; annotations?: unknown }>;
      };
      expect(res.tools).toHaveLength(8);
      expect(res.tools.every((t) => Boolean(t.annotations))).toBe(true);
    });

    it("drives Calculator completely in the background without stealing the user's frontmost window", async () => {
      const frontmostApp = async () => {
        const { execFileSync } = await import("node:child_process");
        return execFileSync("lsappinfo", ["front"], { encoding: "utf8" }).trim();
      };
      const frontBefore = await frontmostApp();

      // Launch Calculator in the background.
      const launched = parseFirstJson(
        await mcp.callTool("computer_app", { app: "com.apple.calculator", action: "launch" }),
      );
      expect(launched.status).toBe("ok");
      await new Promise((r) => setTimeout(r, 600));

      // Verify frontmost app did NOT change on launch!
      expect(await frontmostApp()).toBe(frontBefore);

      // Observe Calculator with screenshot: false (AX-only, fast & cheap)
      const obsRes = await mcp.callTool("computer_observe", {
        app: "Calculator",
        screenshot: false,
        query: "7|6|multiply|equals|Clear|All Clear|Delete",
      });
      const obsMeta = parseFirstJson(obsRes);
      expect(obsMeta.status).toBe("ok");
      expect(obsRes.content.some((c) => c.type === "image")).toBe(false);

      // Compute 7 * 6 = 42 in a SINGLE batched call with look_after (100% background)!
      const actRes = await mcp.callTool("computer_act", {
        app: "Calculator",
        steps: [
          { tool: "click", args: { role: "button", name: "7" } },
          { tool: "click", args: { role: "button", name: "multiply" } },
          { tool: "click", args: { role: "button", name: "6" } },
          { tool: "click", args: { role: "button", name: "equals" } },
        ],
        look_after: true,
        screenshot: false,
      });
      const actMeta = parseFirstJson(actRes);
      expect(actMeta.status).toBe("ok");
      expect((actMeta.result as { foreground: boolean }).foreground).toBe(false);
      const screenText = actRes.content[1]?.text ?? "";
      expect(screenText).toContain("42");

      // CRITICAL PROOF: Frontmost app STILL did NOT change after initial write + overlay attach!
      expect(await frontmostApp()).toBe(frontBefore);

      // Clean up: release overlay/lease and quit Calculator
      const rel = parseFirstJson(await mcp.callTool("computer_session", { action: "release" }));
      expect(rel.status).toBe("ok");
      await mcp.callTool("computer_app", { app: "Calculator", action: "quit" });
    });

    it("blocks password managers and gates clipboard reads behind consent", async () => {
      const blocked = parseFirstJson(await mcp.callTool("computer_observe", { app: "1Password" }));
      expect(blocked.status).toBe("blocked");

      const clip = parseFirstJson(await mcp.callTool("computer_clipboard", { action: "read" }));
      expect(clip.status).toBe("consent_required");
    });
  },
);
