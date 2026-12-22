// What is compared: each system's own MCP server, started the same way in the same VM image. By default cua-driver and Peekaboo
// refuse whatever needs the foreground. Vixi may take it for a moment while nobody uses the Mac, so here they may too.
export const SYSTEMS = {
  vixi: { name: "Vixi Computer Use 2.0.0", command: "vixi-computer mcp" },
  cua: { name: "cua-driver 0.83.0", command: "cua-driver mcp --foreground" },
  "cua-full": {
    name: "cua-driver 0.83.0, full tool list",
    command: "cua-driver mcp --legacy-mcp",
  },
  peekaboo: { name: "Peekaboo 4.10.0", command: "peekaboo mcp --allow-foreground" },
};
