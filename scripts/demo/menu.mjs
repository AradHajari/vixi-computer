// menu.mjs <app> <window title> <menu> [submenu] <item>: runs a menu item in the background, through Vixi.
import { connect } from "./mcp.mjs";

const [app, title, ...path] = process.argv.slice(2);
const vixi = await connect("vixi-computer", ["mcp"]);
const { content } = await vixi.call("computer_list", { app });
const windows = JSON.parse(content[0].text).result.apps.flatMap((entry) => entry.windows);
const window_id = windows.find((window) => window.title.includes(title))?.windowId;
const steps = [{ tool: "invoke_menu", args: { path } }];
const done = await vixi.call("computer_act", { window_id, steps });
if (done.isError) console.log(`${path.join(" > ")}: ${done.content[0].text}`);
vixi.close();
