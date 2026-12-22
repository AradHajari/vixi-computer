# Vixi Computer Use

Let coding agents work in **the apps on your Mac**, in windows you are not using, while you keep typing in yours.

Vixi Computer Use is a local [MCP](https://modelcontextprotocol.io) server with a native overlay. Any MCP client (Claude
Code, Codex, Cursor, VS Code, Gemini CLI and others) gets 8 `computer_*` tools to read windows, click, type, use menus and
draw. Underneath, [cua-driver](https://github.com/trycua/cua) delivers the input. It is the desktop counterpart of
[Vixi for Chrome](https://github.com/AradHajari/vixi-chrome), part of [Vixi](https://tavix.dev), and works on its own.

[![An agent builds a spreadsheet with formulas and a chart from a PDF and a photo, while someone types in TextEdit](docs/media/sheet-demo.gif)](https://tavix.dev/computer)

- **Works in the background.** Clicks, keys and strokes go to the agent's window only. Your pointer, your keyboard and the
  window you are in stay yours.
- **Shows what it does, as it does it.** The window in use has a red outline and a cursor that says what it is doing. The
  click happens when the cursor arrives, not before. It is the same cursor as in Vixi for Chrome.
- **Stops when told.** **Take over** and **Stop** are on the window itself. For a password or a payment the agent hands you
  the window and waits.
- **Draws like a hand.** One press, the whole curve, one release, so a painting app gets a stroke and not a row of dashes.
- **Costs few tokens.** The tool list is 1,570 tokens. A window is read as a short outline with a handle for each control and a
  compact picture, and up to 25 steps fit in one call.
- **Careful by default.** Password managers are off limits, password fields can't be typed into, and terminals, System
  Settings, mail and the clipboard always ask ([SECURITY.md](SECURITY.md)).

## See it work

Both videos are at **[tavix.dev/computer](https://tavix.dev/computer)**, uncut and at their original speed, so the time the
model spends thinking is in them. The agent is Gemini Helium, and somebody is typing in TextEdit all the while. The recorder is
[`scripts/demo.mjs`](scripts/demo.mjs), in a macOS virtual machine.

**A report and a whiteboard, one spreadsheet** (5 min 42 s; the preview above plays at 8×). The agent reads sales from a PDF
and costs from a photo of a whiteboard, types them into LibreOffice Calc, adds formulas for revenue, profit and margin, sorts
and formats the table, inserts a titled chart and saves the file.

@@PAINT@@

## Quick start

You need macOS 14 or newer, Node.js 22 or newer, and Apple's command line tools (`xcode-select --install`). On Linux and
Windows it runs without the overlay and the pen, and is not tested as thoroughly.

```sh
git clone https://github.com/AradHajari/vixi-computer.git
cd vixi-computer
npm ci
npm run build:all
```

1. **Give it its permissions, once.** `setup` downloads the pinned cua-driver, builds **Vixi Computer Use.app** in
   `~/.vixi-computer`, and lets macOS ask for Accessibility and Screen Recording. After that no system prompt interrupts your
   work.

   ```sh
   node dist/cli.mjs setup
   ```

2. **Add the server to your agent.** It is one command that speaks MCP over stdio:

   ```sh
   # Claude Code
   claude mcp add --scope user vixi-computer -- node /absolute/path/to/vixi-computer/dist/cli.mjs mcp

   # Codex
   codex mcp add vixi-computer -- node /absolute/path/to/vixi-computer/dist/cli.mjs mcp
   ```

   Other clients take the same command and arguments in their own format.

3. **Try it.** _"Open Calculator in the background and work out 128 × 64."_

**Update:** `git pull && npm ci && npm run build:all`. The running server is replaced the next time an agent connects.
**Remove:** `node dist/cli.mjs stop`, then delete the server entry in your client, `~/.vixi-computer`, and Vixi Computer Use in
System Settings → Privacy & Security.

## Staying in control

| To                                   | Use                                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| Stop the agent in one window         | **Stop** in the bar at the bottom of that window. **Let Vixi continue** undoes it |
| Use a window the agent is working in | **Take over**, and **Hand back to Vixi** when you are done                        |
| Do the step only you can do          | The agent asks in a banner on the window. Press **Continue** when you are ready   |
| Stop everything                      | `node dist/cli.mjs stop`                                                          |

The bar shrinks to a dot after a moment and opens when you point at it. After 15 seconds without work the outline fades, and
after 90 seconds everything is gone. If you put a window of your own on top, it covers the agent's cursor too. The labels
follow your Mac's language, in 23 languages.

## Tools

| Tool                 | What it does                                                                                                                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computer_list`      | List the running apps and their windows                                                                                                                                                         |
| `computer_observe`   | Read one window: an outline with a handle for each control, and a picture. The whole window, matching rows, or only what changed                                                                |
| `computer_act`       | Run up to 25 steps in one call: click, double-click, right-click, type, set a value, press keys, scroll, drag, use a menu. It can read the result, or the dialog that opened, before it answers |
| `computer_draw`      | Draw up to 50 strokes along points or smooth curves                                                                                                                                             |
| `computer_app`       | Open an app in the background, bring one to the front, quit it                                                                                                                                  |
| `computer_clipboard` | Read or write the clipboard, with your approval                                                                                                                                                 |
| `computer_handoff`   | Give the window to you for a password, a code or a payment, and wait until you are done                                                                                                         |
| `computer_session`   | Show what the agent holds, let go of it, or stop                                                                                                                                                |

Every tool has a strict JSON schema and MCP annotations, so clients can tell reading from acting.

## How it works

```
 agent ──stdio──▶ cli.mjs ──socket──▶ daemon ─┬─▶ Vixi Computer Use.app ──▶ the agent's window
        MCP       one per             one per  │   cua-driver: reads, clicks, keys; pen: strokes
                  session             user     └─▶ overlay: outline, cursor, bar
```

The agent names a control by its handle. The overlay glides the cursor to it and says how long that takes, and the step is
delivered to that one window as the cursor lands.

- **[Architecture](docs/ARCHITECTURE.md)**: the design and its reasons. One call from start to end, how cursor and action stay
  together, why your focus stays put.
- **[Security](SECURITY.md)**: what is protected, how, and what is not.
- **[Protocol](docs/PROTOCOL.md)**: the messages between the parts.
- **[Comparison](docs/COMPARISON.md)**: the same tasks with cua-driver and Peekaboo, graded from the files they leave, and where
  the others do better.

## Configuration

| Variable                      | Default            | Meaning                                                                                      |
| ----------------------------- | ------------------ | -------------------------------------------------------------------------------------------- |
| `VIXI_COMPUTER_APPROVAL_MODE` | `auto`             | `ask` makes every app ask before its first use. In `auto` only protected apps and actions do |
| `VIXI_COMPUTER_HOME`          | `~/.vixi-computer` | Sockets, approvals, log, driver and app (mode `0700`)                                        |
| `VIXI_SIGN_IDENTITY`          | ad-hoc             | A code-signing identity for the app, so that permissions survive updates                     |
| `VIXI_CUA_DRIVER`             | the pinned release | Another cua-driver binary                                                                    |

`node dist/cli.mjs status` shows what works and what is missing; `grants`, `revoke <app..>` and `stop` do what they say.

### If something is wrong

| You see                                                                  | Do this                                                                                                                              |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `setup_required`                                                         | Run `node dist/cli.mjs setup`. It asks for whatever is missing                                                                       |
| macOS asks for permission again after an update                          | The app changed, and macOS treats it as a new one. Run `setup` once. Signing with your own identity (`VIXI_SIGN_IDENTITY`) avoids it |
| macOS asks about the "private window picker" while you record the screen | macOS keeps a separate answer for that situation. Choose Allow                                                                       |
| `user_active`                                                            | The step needs the window in front, and you were typing. The agent can try again when you pause                                      |
| `lease_busy`                                                             | Another agent is working in that window                                                                                              |
| `no_visible_change` in a painting app                                    | Some apps don't repaint a canvas that is fully covered. Leave part of the window visible                                             |

## Development

```sh
npm run typecheck && npm run format:check
npm test                   # unit tests
npm run build:all          # dist/: server, overlay and app launcher
npm run test:e2e           # macOS: the built server in real apps
npm run bench              # the comparison, in macOS virtual machines
npm run bench:schema       # tokens the tool list costs, next to other servers
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the setup and what a pull request needs.

## License

[MIT](LICENSE). cua-driver is MIT too; see [NOTICE](NOTICE).
