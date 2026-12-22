// menu.mjs <app> <window title> <menu> [submenu] <item>: runs a menu item in the background, through Vixi.
import { connect } from "./mcp.mjs";

const [app, title, ...path] = process.argv.slice(2);
const vixi = await connect("vixi-computer", ["mcp"]);
const { content } = await vixi.call("computer_list", { app });
const line = content[0].text.split("\n").find((row) => /^\d/.test(row) && row.includes(title));
const window_id = Number.parseInt(line, 10);
const done = await vixi.call("computer_act", { window_id, steps: [{ tool: "menu", path }] });
if (done.isError) console.log(`${path.join(" > ")}: ${done.content[0].text}`);
vixi.close();
