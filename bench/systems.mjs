// What is compared: each system's own MCP server with its own defaults, started the same way in the same VM image.
export const SYSTEMS = {
  vixi: { name: "vixi-computer 2.0.0", command: "vixi-computer mcp" },
  cua: { name: "cua-driver 0.83.0", command: "cua-driver mcp" },
  "cua-full": {
    name: "cua-driver 0.83.0, full tool list",
    command: "cua-driver mcp --legacy-mcp",
  },
  peekaboo: { name: "Peekaboo 4.10.0", command: "peekaboo mcp" },
};
