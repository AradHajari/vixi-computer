// What each server's tool list costs: tokens that every request to the model carries, whether or not a tool is used.
//
//   node bench/schema.mjs <vm>     in a running VM that was set up with bench/vm/install.sh
//
// Counted with one public tokenizer (o200k_base) for all, so the numbers compare sizes and are not one model's bill.
import { writeFileSync } from "node:fs";
import { getEncoding } from "js-tiktoken";

import { connect } from "./lib/mcp.mjs";
import { inside } from "./lib/vm.mjs";
import { SYSTEMS } from "./systems.mjs";

const [vm] = process.argv.slice(2);
if (!vm) {
  console.error("usage: node bench/schema.mjs <vm>");
  process.exit(2);
}
const tokens = (value) => getEncoding("o200k_base").encode(JSON.stringify(value)).length;

const rows = await Promise.all(
  Object.values(SYSTEMS).map(async ({ name, command }) => {
    const server = await connect(...inside(vm, command));
    const tools = await server.tools();
    server.close();
    const shown = tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    return {
      name,
      tools: tools.length,
      tokens: tokens(shown) + tokens(server.instructions),
      annotated: tools.filter((tool) => tool.annotations).length,
    };
  }),
);
console.table(rows);
writeFileSync(
  new URL("results/schema.json", import.meta.url),
  `${JSON.stringify(rows, null, 2)}\n`,
);
process.exit(0);
