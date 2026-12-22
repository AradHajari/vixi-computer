// What is compared: each system's own MCP server, started the same way in the same VM image. By default cua-driver and Peekaboo
// refuse whatever needs the foreground. Vixi may take it for a moment while nobody uses the Mac, so here they may too.
// (cua-driver's full tool list has no switch for that: there the agent asks for it in the call.)
// cua-driver takes no screenshots on a Mac where macOS may still ask about them, unless it is told that nobody sits at it.
const CUA = "CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1 cua-driver mcp";

export const SYSTEMS = {
  vixi: { name: "Vixi Computer Use 2.0.0", command: "vixi-computer mcp" },
  cua: { name: "cua-driver 0.83.0", command: `${CUA} --foreground` },
  "cua-full": {
    name: "cua-driver 0.83.0, full tool list",
    command: `${CUA} --legacy-mcp`,
  },
  peekaboo: { name: "Peekaboo 4.10.0", command: "peekaboo mcp --allow-foreground" },
};
