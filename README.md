# Vixi Computer Use

Let coding agents work in **the apps on your Mac**, in windows you are not using, while you keep typing in yours.

Vixi Computer Use is a local [MCP](https://modelcontextprotocol.io) server with a native overlay. Any MCP client (Claude
Code, Codex, Cursor, VS Code, Gemini CLI and others) gets 7 `computer_*` tools to read windows, click, type, use menus and
draw. Underneath, [cua-driver](https://github.com/trycua/cua) delivers the input. It is the desktop counterpart of
[Vixi for Chrome](https://github.com/AradHajari/vixi-chrome), part of [Vixi](https://tavix.dev), and works on its own.

[![An agent builds a spreadsheet with formulas and a chart from a PDF and a photo, while someone types in TextEdit](docs/media/sheet-demo.gif)](https://tavix.dev/computer)

- **Works in the background.** Vixi targets one window at a time. Some actions need the front window and wait for a pause.
  If another window of that Mac app is in front, Vixi refuses input until you switch apps. Menus run only in the background.
  See [keyboard and menu limits](SECURITY.md#what-it-cant-protect).
- **Shows what it does, as it does it.** The window in use has a red outline and a cursor that says what it is doing. The
  click happens when the cursor arrives, not before. It is the same cursor as in Vixi for Chrome.
- **Stops when told.** **Take over** and **Stop** are on the window itself. For a password or a payment the agent hands you
  the window and waits.
- **Draws like a hand.** One press, the whole curve, one release, so a painting app gets a stroke and not a row of dashes.
- **Reads little, and once.** A window is a short outline in which every control has a ref that stays the same. After steps the
  agent gets only what changed. The tool list and server instructions take about 1,400 tokens with `o200k_base`.
- **Batches its steps.** One `computer_act` call runs up to 50 of them, in several windows and apps if need be, and goes on in
  the dialogs they open.
- **Careful by default.** Password managers are off limits, password fields can't be typed into, and terminals, System
  Settings, mail and the clipboard always ask ([SECURITY.md](SECURITY.md)).
- **Device-local by design.** Vixi Computer Use stays on the machine it controls over a private `0600` socket. To control
  another computer, run your agent—or delegate a Vixi thread—on that computer.

## Benchmark

The same four tasks with three tools: a spreadsheet, a PDF and a photo, menus and dialogs, a brush on a canvas. All three tools
finish them, and all three may take the front window. The difference is what it costs, and whether you can go on working meanwhile.

|                                                           | Vixi Computer Use | cua-driver | Peekaboo |
| --------------------------------------------------------- | ----------------: | ---------: | -------: |
| Tasks finished, of 12                                     |            **12** |     **12** |   **12** |
| Seconds for a task                                        |          **66 s** |      112 s |    169 s |
| Calls the model has to make                               |           **9.5** |         18 |       36 |
| Tokens the model reads and writes                         |          **238k** |       891k |    1922k |
| API cost of a task                                        |         **$0.13** |      $0.25 |    $0.42 |
| Tasks in which another window came to the front, of 12    |             **6** |         12 |       12 |
| Time your window was not in front, all tasks              |          **23 s** |     1134 s |   1909 s |
| Tasks finished while somebody types without a pause, of 3 |                 0 |      **3** |    **3** |
| What they type that never arrives                         |          **0.3%** |        53% |      78% |

<details>
<summary>Every task, and cua-driver with its full tool list</summary>

| Seconds, median (range); calls                         |                Vixi 2.0.0 |         cua-driver 0.83.0 | cua-driver 0.83.0, full tool list |           Peekaboo 4.10.0 |
| ------------------------------------------------------ | ------------------------: | ------------------------: | --------------------------------: | ------------------------: |
| Spreadsheet: add a formula column, sort, save          |    80 (74–87); 11 (11–12) |  101 (99–171); 17 (15–23) |         174 (159–292); 37 (31–39) | 177 (168–197); 36 (36–42) |
| Two sources: read a PDF and a photo, write a text file |       49 (45–58); 8 (6–8) |    60 (55–63); 11 (11–11) |             59 (45–63); 11 (9–11) |    70 (65–75); 16 (15–17) |
| Menus and dialogs: rotate a picture and export it      |       45 (37–46); 6 (5–6) |  122 (91–176); 19 (17–23) |          141 (94–199); 28 (21–36) |  125 (98–170); 35 (31–38) |
| Canvas: trace two outlines with a brush                | 244 (202–318); 13 (13–21) | 359 (207–415); 30 (21–40) |         489 (269–575); 56 (32–92) | 461 (428–600); 88 (66–89) |

</details>

Medians of 12 tasks done by Gemini Helium on a MacBook Pro, each in a fresh copy of macOS, at the list prices of December 22, 2026. cua-driver is shown with its default tools. With its full list it was slower and dearer, but only 21% of the typing got lost.
When somebody types without ever pausing, Vixi waits instead of taking the keyboard, so it did not finish those three tasks. See
[the tasks and how they are graded](bench/tasks.mjs) and [the method and its limits](docs/COMPARISON.md).

## See it work

Three recordings of agents using Vixi Computer Use on their own, while somebody types in TextEdit. The full videos are at
**[tavix.dev/computer](https://tavix.dev/computer)**, at their original speed: only the waits before the first call and after the
last one are cut. They were filmed in a macOS virtual machine by [`scripts/demo.mjs`](scripts/demo.mjs).

| Video                                      | Model             | Length      | Tokens | API cost |
| ------------------------------------------ | ----------------- | ----------- | -----: | -------: |
| A report and a whiteboard, one spreadsheet | Gemini Helium     | 4 min 12 s  |  1.74M |    $0.46 |
| The Starry Night, by hand                  | Gemini Helium     | 18 min 21 s |  2.80M |    $0.86 |
| A bearing housing, from its drawing        | Claude Sonnet 5.6 | 16 min 14 s |  9.97M |    $2.31 |

Costs are the list prices of December 22, 2026 ([Gemini](https://aistudio.google.com/docs/pricing),
[Claude](https://platform.claude.com/docs/en/about-claude/pricing)). Most of the tokens are the conversation, which a model reads
again with every call: 92 to 98% of the input came from the cache.

**A report and a whiteboard, one spreadsheet** (preview above, at 8×). **Gemini Helium** reads sales from a PDF and costs from a
photo of a whiteboard, types them into LibreOffice Calc, adds formulas for revenue, profit and margin, sorts and formats the
table, inserts a titled chart and saves the file. It takes 27 tool calls, 22 of them batches of steps.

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

On macOS you need macOS 14 or newer, Node.js 22 or newer, and Apple's command line tools (`xcode-select --install`).
The overlay and pen require macOS. Windows is untested.

Linux support is experimental. Use an unlocked X11 desktop with AT-SPI and `loginctl`. Keep one window open per
app process. The Linux driver can combine several windows in one reply, so Vixi refuses ambiguous reads and input.
For typing and some window checks Vixi uses the system Python 3 with AT-SPI bindings (`python3-gi` and
`gir1.2-atspi-2.0` on Ubuntu). Some single-line GTK fields look identical to password fields and require manual input.
For Qt apps, use a text field ref to type. Sending keys requires an accessible, focused editable field.
If a form mixes editable and read-only fields, or a field lacks accessible editing controls, Vixi may ask you to type.
This prevents an edit intended for one field from ending up in another.
On Wayland, only X11 apps running through XWayland are visible. Some keys and app commands may be refused.
Full-screen capture is disabled because Vixi cannot check native Wayland windows for private content.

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

   Run `node dist/cli.mjs install` to print the commands and JSON with the actual paths on this computer.
   Use the full paths in desktop clients that start without your shell's PATH.

3. **Try it.** _"Open Calculator in the background and work out 128 × 64."_

**Update** with `git pull && npm ci && npm run build:all`. Reconnect the MCP client when current work is finished.
**Remove:** `node dist/cli.mjs stop`, then delete the server entry in your client, `~/.vixi-computer`, and Vixi Computer Use in
System Settings → Privacy & Security.

### Using more than one computer

Run setup on each desktop where you want to control apps. In T3 Code, select the linked computer and add the server
under **Settings → Tools** there. Each machine runs its own local server. No incoming Vixi port is needed.

Run `node dist/cli.mjs status` on the target and copy the exact `computer` value. You can pin an MCP entry to that name.
For a computer named `studio.local`, the end of the command looks like this.

```sh
node /absolute/path/to/vixi-computer/dist/cli.mjs mcp --device studio.local
```

If the name differs, the server exits before it connects to the desktop. Give computers distinct names and update the
entry after a rename. The name catches configuration mistakes. Your client's authenticated connection establishes
which machine you reached.

Ask the agent to check `computer_session` with `action: "status"` before working. After changing computers, list the
windows again. Approvals, window numbers, and element refs stay on the original machine. Open any local approval link
on the computer named in the request.

## Staying in control

| To                                   | Use                                                                                |
| ------------------------------------ | ---------------------------------------------------------------------------------- |
| Stop the agent in one window         | **Stop** in the bar at the bottom of that window. **Let Vixi continue** undoes it  |
| Use a window the agent is working in | **Take over**, and **Hand back to Vixi** when you are done                         |
| Do the step only you can do          | Open the requested window yourself and press **Continue** on its banner when ready |
| Stop everything                      | `node dist/cli.mjs stop`                                                           |

The bar shrinks to a dot after a moment and opens when you point at it. After 15 seconds without work the outline fades, and
after 90 seconds everything is gone. If you put a window of your own on top, it covers the agent's cursor too. The labels
follow your Mac's language, in 23 languages.

## Tools

| Tool                 | What it does                                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computer_list`      | List the open windows                                                                                                                                                                                                       |
| `computer_observe`   | Read one or several windows: an outline with a ref for each control, and a picture if asked for. All of it, matching lines, or only what changed                                                                            |
| `computer_act`       | Run a batch of up to 50 steps in one call, in one or several windows, and return what changed. Steps are click, double-click, triple-click, right-click, type, press, set a value, menu, scroll, drag, hover, draw and wait |
| `computer_app`       | Open an app in the background and read it, bring a window to the front, quit an app                                                                                                                                         |
| `computer_clipboard` | Read or write the clipboard, with your approval                                                                                                                                                                             |
| `computer_handoff`   | Give the window to you for a password, a code or a payment, and wait until you are done                                                                                                                                     |
| `computer_session`   | Show what the agent holds, let go of it, or stop                                                                                                                                                                            |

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

To keep agents out of an app for good, name it in `~/.vixi-computer/blocked.json`: `{ "com.apple.TextEdit": ["TextEdit"] }`.

`node dist/cli.mjs status` shows what works and what is missing; `grants`, `revoke <app..>` and `stop` do what they say.

### If something is wrong

| You see                                                                  | Do this                                                                                                                                   |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `setup_required`                                                         | Run `node dist/cli.mjs setup`. It asks for whatever is missing                                                                            |
| macOS asks for permission again after an update                          | The app changed, and macOS treats it as a new one. Run `setup` once. Signing with your own identity (`VIXI_SIGN_IDENTITY`) avoids it      |
| macOS asks about the "private window picker" while you record the screen | macOS keeps a separate answer for that situation. Choose Allow                                                                            |
| `user_active`                                                            | Another window of the same Mac app is in front, or a foreground action needs a pause. Switch apps or wait, then resume at the failed step |
| `mac_locked`                                                             | The lock screen is on. Unlock the Mac                                                                                                     |
| `lease_busy`                                                             | Another agent is working in that window                                                                                                   |
| `no_visible_change` in a painting app                                    | Some apps don't repaint a canvas that is fully covered. Leave part of the window visible                                                  |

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

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE). cua-driver is MIT; see [NOTICE](NOTICE).
