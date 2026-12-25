// `vixi-computer install`: show or write MCP registration for coding agents.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const NAME = "vixi-computer";

export function resolvedMcpEntry(): { command: string; args: readonly string[] } {
  const cli = NodeURL.fileURLToPath(new URL("./cli.mjs", import.meta.url));
  if (NodeFS.existsSync(cli)) {
    return { command: process.execPath, args: [cli, "mcp"] };
  }
  return { command: "npx", args: ["-y", "vixi-computer", "mcp"] };
}

/** Add the server under `mcpServers` in a T3 Code / Vixi settings.json, keeping everything else. */
export function addToSettings(path: string, entry = resolvedMcpEntry()): boolean {
  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    settings = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  const rawServers = settings.mcpServers;
  if (
    rawServers !== undefined &&
    (typeof rawServers !== "object" || rawServers === null || Array.isArray(rawServers))
  ) {
    return false;
  }
  const servers = { ...(rawServers as Record<string, unknown> | undefined) };
  if (servers[NAME]) return true;
  servers[NAME] = entry;
  const dir = NodePath.dirname(path);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify({ ...settings, mcpServers: servers }, null, 2)}\n`);
  NodeFS.renameSync(tmp, path);
  return true;
}

export function install(options: { readonly write?: boolean } = {}): string {
  const entry = resolvedMcpEntry();
  const lines: string[] = [];
  if (options.write) {
    const home = NodeOS.homedir();
    for (const dir of [".t3", ".vixi"]) {
      const userdata = NodePath.join(home, dir, "userdata");
      if (!NodeFS.existsSync(userdata)) continue;
      const settings = NodePath.join(userdata, "settings.json");
      lines.push(
        addToSettings(settings, entry)
          ? `Added ${NAME} to ${settings} (restart T3 Code / Vixi if it was running)`
          : `Skipped ${settings}: not valid JSON`,
      );
    }
    lines.push("");
  } else {
    lines.push(
      "Register in T3 Code / Vixi via Settings → Tools (or pass --write while the app is closed).",
      "",
    );
  }
  const command = [entry.command, ...entry.args].map(shellWord).join(" ");
  lines.push(
    "CLI registration:",
    `  claude mcp add --scope user ${NAME} -- ${command}`,
    `  codex mcp add ${NAME} -- ${command}`,
    "",
    "Any MCP client (JSON):",
    JSON.stringify({ mcpServers: { [NAME]: entry } }, null, 2),
  );
  return lines.join("\n");
}

/** A literal path in the printed registration commands (PowerShell on Windows). */
function shellWord(word: string): string {
  if (/^[a-zA-Z0-9_./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
}
