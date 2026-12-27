import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { addToSettings } from "../src/install.ts";
import { tempDir } from "./helpers.ts";

const HOST = { name: "VIXI_PREVIEW_HOST", value: "t3", sensitive: false };
const entry = { command: "node", args: ["cli.mjs", "mcp", "--chrome", "/chrome.mjs"] };

function added(settings: object | undefined, times = 1): unknown {
  const path = join(tempDir(), "settings.json");
  if (settings) writeFileSync(path, JSON.stringify(settings));
  for (let i = 0; i < times; i++) expect(addToSettings(path, entry)).toBeUndefined();
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("adding the server to T3 Code", () => {
  const server = { enabled: true, transport: { type: "stdio", ...entry, env: [HOST] } };

  it("writes it the way T3 Code reads it, once, and leaves the rest alone", () => {
    expect(added(undefined)).toEqual({ mcpServers: { "vixi-computer": server } });
    const other = { enabled: true, transport: { type: "http", url: "https://example.com" } };
    expect(added({ theme: "dark", mcpServers: { other } }, 2)).toEqual({
      theme: "dark",
      mcpServers: { other, "vixi-computer": server },
    });
  });

  it("replaces what 2.0 wrote, which T3 Code cannot read", () => {
    expect(added({ mcpServers: { "vixi-computer": entry } })).toEqual({
      mcpServers: { "vixi-computer": server },
    });
  });

  it("leaves one alone that is reached in another way, and says so", () => {
    const path = join(tempDir(), "settings.json");
    const server = { enabled: true, transport: { type: "http", url: "https://example.com" } };
    const settings = JSON.stringify({ mcpServers: { "vixi-computer": server } });
    writeFileSync(path, settings);
    expect(addToSettings(path, entry)).toMatch(/not started from here/);
    expect(readFileSync(path, "utf8")).toBe(settings);
  });

  it("goes with the Vixi for Chrome it is told about now", () => {
    const args = ["cli.mjs", "mcp", "--chrome", "/old.mjs", "--device", "a"];
    const transport = { type: "stdio", command: "node", args, env: [HOST] };
    expect(added({ mcpServers: { "vixi-computer": { enabled: true, transport } } }, 2)).toEqual({
      mcpServers: {
        "vixi-computer": {
          enabled: true,
          transport: {
            ...transport,
            args: ["cli.mjs", "mcp", "--device", "a", "--chrome", "/chrome.mjs"],
          },
        },
      },
    });
  });

  it("keeps the user's own settings of it, and adds what it lacks", () => {
    const env = [{ name: "VIXI_COMPUTER_APPROVAL_MODE", value: "ask", sensitive: false }];
    const transport = { type: "stdio", command: "bun", args: ["x", "mcp", "--device", "a"], env };
    expect(added({ mcpServers: { "vixi-computer": { enabled: false, transport } } }, 2)).toEqual({
      mcpServers: {
        "vixi-computer": {
          enabled: false,
          transport: {
            ...transport,
            args: [...transport.args, "--chrome", "/chrome.mjs"],
            env: [...env, HOST],
          },
        },
      },
    });
  });
});
