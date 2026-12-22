# Vixi Computer Use

Let coding agents work in **the apps on your Mac**, in windows you are not using, while you keep typing in yours.

Vixi Computer Use is a local [MCP](https://modelcontextprotocol.io) server with a native overlay. Any MCP client (Claude
Code, Codex, Cursor, VS Code, Gemini CLI and others) gets 7 `computer_*` tools to read windows, click, type, use menus and
draw. Underneath, [cua-driver](https://github.com/trycua/cua) delivers the input. It is the desktop counterpart of
[Vixi for Chrome](https://github.com/AradHajari/vixi-chrome), part of [Vixi](https://tavix.dev), and works on its own.

[![An agent builds a spreadsheet with formulas and a chart from a PDF and a photo, while someone types in TextEdit](docs/media/sheet-demo.gif)](https://tavix.dev/computer)

- **Works in the background.** Clicks, keys and strokes go to the agent's window only. Your pointer, your keyboard and the
  window you are in stay yours. An app that puts itself in front is sent back at once.
- **Shows what it does, as it does it.** The window in use has a red outline and a cursor that says what it is doing. The
  click happens when the cursor arrives, not before. It is the same cursor as in Vixi for Chrome.
- **Stops when told.** **Take over** and **Stop** are on the window itself. For a password or a payment the agent hands you
  the window and waits.
- **Draws like a hand.** One press, the whole curve, one release, so a painting app gets a stroke and not a row of dashes.
- **Reads little, and once.** A window is a short outline in which every control has a ref that stays the same. After steps the
  agent gets only what changed. The whole tool list is 1,358 tokens.
- **Batches its steps.** One `computer_act` call runs up to 50 of them, in several windows and apps if need be, and goes on in
  the dialogs they open.
- **Careful by default.** Password managers are off limits, password fields can't be typed into, and terminals, System
  Settings, mail and the clipboard always ask ([SECURITY.md](SECURITY.md)).

## See it work

Three recordings of agents using Vixi Computer Use on their own, while somebody types in TextEdit. The full videos are at
**[tavix.dev/computer](https://tavix.dev/computer)**, at their original speed: only the waits before the first call and after the
last one are cut. They were filmed in a macOS virtual machine by [`scripts/demo.mjs`](scripts/demo.mjs).

| Video                                      | Model             | Length      | Tokens | API cost |
| ------------------------------------------ | ----------------- | ----------- | -----: | -------: |
| A report and a whiteboard, one spreadsheet | Gemini Helium     | 5 min 53 s  |  1.85M |    $0.53 |
| The Starry Night, by hand                  | Gemini Helium     | 18 min 21 s |  2.80M |    $0.86 |
| A bearing housing, from its drawing        | Claude Sonnet 5.6 | 16 min 14 s |  9.97M |    $2.31 |

Costs are the list prices of December 22, 2026 ([Gemini](https://aistudio.google.com/docs/pricing),
[Claude](https://platform.claude.com/docs/en/about-claude/pricing)). Most of the tokens are the conversation, which a model reads
again with every call: 92 to 98% of the input came from the cache.

**A report and a whiteboard, one spreadsheet** (preview above, at 8×). **Gemini Helium** reads sales from a PDF and costs from a
photo of a whiteboard, types them into LibreOffice Calc, adds formulas for revenue, profit and margin, sorts and formats the
table, inserts a titled chart and saves the file. It takes 31 tool calls, 24 of them batches with 180 steps in all.

**The Starry Night, by hand** (preview below, at 60×). **Gemini Helium** looks at Van Gogh's painting in Preview and paints it in
[Krita](https://krita.org) with 682 brush strokes, in 29 tool calls.

![Gemini Helium paints The Starry Night in Krita](docs/media/painting-demo.gif)

**A bearing housing, from its drawing** (below, at 60×). **Claude Sonnet 5.6** reads the dimensions from a technical drawing and models
the part in [Blender](https://www.blender.org) with the mouse and the keyboard, as a person would: a plate with a boss, a bearing
seat and bore, two sets of holes, four ribs and the bolts. Then it gives them materials, sets up a camera and renders the picture.
Blender says nothing about its windows to macOS, so all 671 steps go by pictures.

![Claude Sonnet 5.6 models a bearing housing in Blender from its technical drawing](docs/media/housing-demo.gif)

- **Work:** 88 tool calls, 80 of them batches of steps.
- **Check:** a [script](scripts/demo/housing-check.py) compared the saved file with the drawing. The housing is one solid part, and all 18 checks passed, from the size of every hole to the bolts in their counterbores.
- **Limits:** the drawing was made for this demo. No scripting was allowed, and the agent was told so.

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

| Tool                 | What it does                                                                                                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computer_list`      | List the open windows                                                                                                                                                                                         |
| `computer_observe`   | Read one or several windows: an outline with a ref for each control, and a picture if asked for. All of it, matching lines, or only what changed                                                              |
| `computer_act`       | Run a batch of up to 50 steps in one call, in one or several windows, and return what changed. Steps are click, double-click, right-click, type, press, set a value, menu, scroll, drag, hover, draw and wait |
| `computer_app`       | Open an app in the background and read it, bring a window to the front, quit an app                                                                                                                           |
| `computer_clipboard` | Read or write the clipboard, with your approval                                                                                                                                                               |
| `computer_handoff`   | Give the window to you for a password, a code or a payment, and wait until you are done                                                                                                                       |
| `computer_session`   | Show what the agent holds, let go of it, or stop                                                                                                                                                              |

This is a window as an agent reads it, and what it gets back after typing into it:

```
window 165 "Q3 profit.ods" (LibreOffice)
A1 "Product" | B1 "Price" | C1 "July"
A2 "Sourdough" | B2 "4.50" | C2 "412"
combobox e20 "Name Box" = "A1"
button e31 "Save", e32 "Undo", e33 "Chart"
menus: File, Edit, View, Insert, Format, Sheet, Data

computer_act { window_id: 165, steps: [{ tool: "type", ref: "D2", text: "=B2*C2\n" }] }

window 165 "Q3 profit.ods" (LibreOffice), changes:
~ D2 "1854"
~ combobox e20 "Name Box" = "D3"
```

Every tool has a strict JSON schema and MCP annotations, so clients can tell reading from acting.

## How it works

```
 agent ──stdio──▶ cli.mjs ──socket──▶ daemon ─┬─▶ Vixi Computer Use.app ──▶ the agent's window
        MCP       one per             one per  │   cua-driver: reads, clicks; pen and keys
                  session             user     └─▶ overlay: outline, cursor, bar
```

The agent names a control by its ref. The overlay glides the cursor to it and says how long that takes, and the step is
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
