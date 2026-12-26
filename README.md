# Vixi Computer Use

Let coding agents work in **the apps on your Mac**, in windows behind yours, while you keep typing.

Vixi Computer Use is a local [MCP](https://modelcontextprotocol.io) server with a native overlay. It
gives Claude Code, Codex, Cursor, VS Code, Gemini CLI and other MCP clients 7 tools to read windows,
click, type, use menus and draw. [cua-driver](https://github.com/trycua/cua) handles most of the
reading and input. It is the desktop counterpart of
[Vixi for Chrome](https://github.com/AradHajari/vixi-chrome) and part of
[Vixi](https://tavix.dev), but works without either.

https://github.com/user-attachments/assets/7d2ff36f-e967-49ca-ae2c-0f8dd500d739

_**1× real time** (4 min 13 s) with play, pause, scrub and speed controls. More full-resolution
videos at [tavix.dev/computer](https://tavix.dev/computer#demos)._

- **Works behind your windows.** Most steps run in the background, and your pointer stays put. Some
  need the front window for a moment, so Vixi waits until you pause. It won't click or type in one
  window of an app while you're in another window of the same app.
  [When focus can still move](SECURITY.md#what-it-cant-protect).
- **Shows you what it's doing.** The agent's window gets a red outline and a labelled cursor. The
  click lands when the cursor arrives.
- **Stops when you say so.** **Take over** and **Stop** are on the window itself. Agents are told to
  hand passwords, 2FA codes and payments to you.
- **Draws like a hand.** One press, the whole curve, one release. Painting apps get a real stroke.
- **Needs fewer calls.** One call runs up to 50 steps, across several windows and the dialogs they
  open.
- **Reads less.** A window is a short outline, and after each call the agent usually gets only what
  changed (falling back to the full outline when most of it changed). The tool list and instructions
  take about 1,450 tokens (`o200k_base`).
- **Asks before the risky parts.** Known password managers, such as 1Password and Bitwarden, are
  blocked, and so is typing into password fields it recognizes. Known terminals, System Settings,
  Apple Mail and the clipboard always ask. [What's covered, and what isn't](SECURITY.md).

## Quick start

You need macOS 14 or newer, Node.js 22 or newer, and Apple's command line tools
(`xcode-select --install`). Linux is experimental ([see below](#linux)); Windows is untested.

```sh
git clone https://github.com/AradHajari/vixi-computer.git
cd vixi-computer
npm ci
npm run build:all
```

1. **Allow it on your Mac, once.**

   ```sh
   node dist/cli.mjs setup
   ```

   This downloads the pinned cua-driver, builds **Vixi Computer Use.app** in `~/.vixi-computer`, and
   has macOS ask for Accessibility and Screen Recording.

2. **Add it to your agent.**

   ```sh
   node dist/cli.mjs install
   ```

   This prints ready-to-paste commands for Claude Code and Codex, and JSON for any other MCP client,
   with the exact paths on your computer already filled in. It changes nothing by itself. The
   commands look like this:

   ```sh
   claude mcp add --scope user vixi-computer -- /path/to/node /path/to/vixi-computer/dist/cli.mjs mcp
   codex mcp add vixi-computer -- /path/to/node /path/to/vixi-computer/dist/cli.mjs mcp
   ```

   In T3 Code or Vixi, add the server under **Settings → Tools**. Or close the app and run
   `node dist/cli.mjs install --write`, which adds it to their settings file.

3. **Try it.** _"Open Calculator in the background and work out 128 × 64."_

**Update:** `git pull && npm ci && npm run build:all`, then reconnect your MCP client when its
current work is done. If the update bumps the pinned driver version, run `node dist/cli.mjs setup`
once before reconnecting.

**Remove:** delete the server from your MCP client and run `node dist/cli.mjs stop`. Then delete
`~/.vixi-computer`, and remove Vixi Computer Use in System Settings → Privacy & Security.

### Linux

<details>
<summary>Experimental: what you need, and what doesn't work yet</summary>

**You need**

- an unlocked X11 desktop with AT-SPI and `loginctl`
- the system Python 3 with AT-SPI bindings (`python3-gi` and `gir1.2-atspi-2.0` on Ubuntu)

**Limits**

- **No overlay and no pen.** Both need macOS.
- **One window per app process.** The driver can mix several windows into one reply, so Vixi refuses
  to read or type when it can't tell them apart.
- **GTK:** some single-line fields look just like password fields. You have to fill those in
  yourself.
- **Qt:** typing needs the ref of a text field. Sending keys needs an accessible, editable field
  that has focus.
- **Mixed forms:** if a form also has read-only fields, or fields without accessible editing
  controls, Vixi may ask you to type, so that text doesn't end up in the wrong field.
- **Wayland:** only X11 apps running through XWayland are visible, and some keys and app commands
  may be refused. Full-screen pictures are off, because Vixi can't check native Wayland windows for
  private content.

</details>

### More than one computer

Vixi only controls the computer it runs on, and opens no port to the network. To work on another
computer, install it there and run your agent there. In T3 Code, select the linked computer and add
the server under its **Settings → Tools**.

To avoid mixing them up, pin an MCP entry to one computer. Run `node dist/cli.mjs status` on it, copy
the `computer` value, and add it to the end of the command:

```sh
node /path/to/vixi-computer/dist/cli.mjs mcp --device studio.local
```

If the name doesn't match, the server exits before it touches the desktop. This catches
configuration mistakes and is not a security check: two computers can share a name. Give each its
own, and update the entry if you rename one.

After switching computers, have the agent check `computer_session` with `action: "status"` and list
the windows again. Approvals, window ids and refs don't carry over. Open approval links on the
computer that asked.

## See it work

Three recordings of agents working on their own while a typing script writes into TextEdit with
random pauses. The spreadsheet video above plays in real time with player controls; the other two
previews below are sped-up GIFs. The full videos run in real time. Only the waits before the first
call and after the last one are cut.

| Demo                                                         | Model             | Preview speed        | Full video speed | Full video length | Tokens | API cost |
| ------------------------------------------------------------ | ----------------- | -------------------- | ---------------: | ----------------: | -----: | -------: |
| [A spreadsheet from a report and a whiteboard](#spreadsheet) | Gemini Helium     | 1× real time (video) |   `1× real time` |        4 min 13 s |  1.74M |    $0.46 |
| [The Starry Night, by hand](#the-starry-night)               | Gemini Helium     | 60× (GIF)            |   `1× real time` |       18 min 21 s |  2.80M |    $0.86 |
| [A bearing housing, from its drawing](#bearing-housing)      | Claude Sonnet 5.6 | 60× (GIF)            |   `1× real time` |       16 min 14 s |  9.97M |    $2.31 |

Costs use the list prices of December 22, 2026 ([Gemini](https://aistudio.google.com/docs/pricing),
[Claude](https://platform.claude.com/docs/en/about-claude/pricing)). A model reads the conversation
again with every call, and 92 to 98% of the input came from the cache.

### Spreadsheet

**27 tool calls, 22 of them batches.** Gemini Helium reads sales from a PDF and costs from a photo
of a whiteboard, and types them into LibreOffice Calc. It adds formulas for revenue, profit and
margin, sorts and formats the table, inserts a titled chart and saves the file. This is the video at
the top of the page.

### The Starry Night

**682 brush strokes in 29 tool calls.** Gemini Helium looks at Van Gogh's painting in Preview and
paints it in [Krita](https://krita.org).

[![Gemini Helium paints The Starry Night in Krita](docs/media/painting-demo.gif)](https://tavix.dev/computer#demos)

_Replay at **60× speed**. Watch the full video in real time (1×) at [tavix.dev/computer](https://tavix.dev/computer#demos)._

### Bearing housing

**671 steps in 88 tool calls, 80 of them batches.** Claude Sonnet 5.6 reads the dimensions from a
technical drawing and models the part in [Blender](https://www.blender.org) with mouse and keyboard:
a plate with a boss, a bearing seat and bore, two sets of holes, four ribs and the bolts. Then it
adds materials, sets up a camera and renders the picture. Blender tells macOS nothing about what is
in its windows, so the agent works from pictures alone.

[![Claude Sonnet 5.6 models a bearing housing in Blender from its technical drawing](docs/media/housing-demo.gif)](https://tavix.dev/computer#demos)

_Replay at **60× speed**. Watch the full video in real time (1×) at [tavix.dev/computer](https://tavix.dev/computer#demos)._

A [script](scripts/demo/housing-check.py) compared the saved file with the drawing, and all 18
checks passed, from the size of every hole to the bolts in their counterbores. We made the drawing
for this demo. The agent was told not to use scripts or add-ons.

## Benchmark

**Historical results from December 22, 2026: Vixi 2.0.0, cua-driver 0.83.0 and Peekaboo 4.10.0.**
Vixi has changed since, and there is no full run of a later version.

Gemini Helium did four tasks three times with each tool: a spreadsheet, a PDF and a photo, menus and
dialogs, and a brush on a canvas. Every tool was allowed to take the front window.

| Median per task, unless noted                      | Vixi 2.0.0 | cua-driver 0.83.0 | Peekaboo 4.10.0 |
| -------------------------------------------------- | ---------: | ----------------: | --------------: |
| Tasks passed                                       |      12/12 |             12/12 |           12/12 |
| Time                                               |   **66 s** |             112 s |           169 s |
| Tool calls                                         |    **9.5** |                18 |              36 |
| Tokens read and written                            |   **238k** |              891k |          1,922k |
| API cost                                           |  **$0.13** |             $0.25 |           $0.42 |
| Tasks in which another window came to the front    |   **6/12** |             12/12 |           12/12 |
| Time your window wasn't in front, all 12 tasks     |   **23 s** |           1,134 s |         1,909 s |
| **While somebody types nonstop** (a separate test) |            |                   |                 |
| Tasks finished                                     |        0/3 |           **3/3** |         **3/3** |
| Keys that never arrived                            |   **0.3%** |               53% |             78% |

**The tradeoff:** Vixi waits for a pause before it takes the front window. In the last test, a
program typed three keys a second without ever pausing. 99.7% of its keys arrived, but Vixi finished
none of the three tasks. The other tools finished all three and lost more than half of the keys.

<details>
<summary>Results for each task, and cua-driver with its full tool list</summary>

Vixi 2.0.0, cua-driver 0.83.0 and Peekaboo 4.10.0, December 22, 2026. Median seconds (range); median
calls (range).

| Task                                                   |                Vixi 2.0.0 |         cua-driver 0.83.0 | cua-driver 0.83.0, full tool list |           Peekaboo 4.10.0 |
| ------------------------------------------------------ | ------------------------: | ------------------------: | --------------------------------: | ------------------------: |
| Spreadsheet: add a formula column, sort, save          |    80 (74–87); 11 (11–12) |  101 (99–171); 17 (15–23) |         174 (159–292); 37 (31–39) | 177 (168–197); 36 (36–42) |
| Two sources: read a PDF and a photo, write a text file |       49 (45–58); 8 (6–8) |    60 (55–63); 11 (11–11) |             59 (45–63); 11 (9–11) |    70 (65–75); 16 (15–17) |
| Menus and dialogs: rotate a picture and export it      |       45 (37–46); 6 (5–6) |  122 (91–176); 19 (17–23) |          141 (94–199); 28 (21–36) |  125 (98–170); 35 (31–38) |
| Canvas: trace two outlines with a brush                | 244 (202–318); 13 (13–21) | 359 (207–415); 30 (21–40) |         489 (269–575); 56 (32–92) | 461 (428–600); 88 (66–89) |

With its full tool list, cua-driver used more tokens and cost more, but lost only 21% of the keys in
the nonstop-typing test.

</details>

Each trial ran in a fresh macOS virtual machine on a MacBook Pro. It is one model and few trials,
and we made both the tasks and one of the tools. See
[the tasks and how they're graded](bench/tasks.mjs), [the method and its limits](docs/COMPARISON.md#method),
and [when another tool is the better choice](docs/COMPARISON.md#which-one-to-use).

## Staying in control

| To                                   | Do this                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| Stop the agent in one window         | Press **Stop** at the bottom of that window. **Let Vixi continue** undoes it          |
| Use a window the agent is working in | Press **Take over**, then **Hand back to Vixi** when you're done                      |
| Do a step only you can do            | Open the window the agent asks for, do the step, and press **Continue** on its banner |
| Stop everything                      | Run `node dist/cli.mjs stop`                                                          |

Stop lasts two minutes and Take over lasts 15, unless you end them sooner. Neither undoes what
already reached the app.

The bar shrinks to a dot after a moment and opens when you point at it. The outline fades after 15
seconds without work, and everything is gone after 90. Labels follow your Mac's language, in 23
languages.

## Tools

| Tool                 | What it does                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `computer_list`      | List the open windows                                                                                                                                                                            |
| `computer_observe`   | Read up to 6 windows as outlines with a ref for each control: everything, matching lines, or only what changed. Adds a picture if asked                                                          |
| `computer_act`       | Run up to 50 steps in one or several windows and return what changed: click, double-click, triple-click, right-click, type, press keys, set a value, use a menu, scroll, drag, hover, draw, wait |
| `computer_app`       | Open an app in the background and read it, bring a window to the front, quit an app, or force-quit it (`kill`, which always asks you)                                                            |
| `computer_clipboard` | Read or write the clipboard. Always asks you                                                                                                                                                     |
| `computer_handoff`   | Ask you to do a password, a code or a payment, and wait until you're done                                                                                                                        |
| `computer_session`   | Show which computer this is and what the agent holds, let go of its windows, or stop                                                                                                             |

This is what an agent reads, and what it gets back after typing a formula:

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

The server checks arguments before a call runs. Unknown fields, unknown kinds of steps and batches
of more than 50 steps are refused, with a message that says what to fix. MCP annotations tell
clients which tools only read.

## How it works

```
 agent ──stdio──▶ cli.mjs ──socket──▶ daemon ─┬─▶ Vixi Computer Use.app ──▶ the agent's window
        MCP       one per             one per  │   cua-driver: reads, clicks; pen and keys
                  session             user     └─▶ overlay: outline, cursor, bar
```

The agent names a control by its ref. The overlay moves the cursor there and says how long that
takes, and the step is sent to that window as the cursor lands. The daemon listens on a private
`0600` socket that only your account can open.

- **[Architecture](docs/ARCHITECTURE.md)**: one call from start to end, the checks before each step,
  and [what happens to your focus and keyboard](docs/ARCHITECTURE.md#4-focus-and-your-keyboard)
- **[Security](SECURITY.md)**: what is blocked, what asks, and where the protection ends
- **[Protocol](docs/PROTOCOL.md)**: the messages between the parts
- **[Comparison](docs/COMPARISON.md)**: the full benchmark, and where the other tools do better

## Configuration

| Variable                      | Default            | Meaning                                                                                          |
| ----------------------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| `VIXI_COMPUTER_APPROVAL_MODE` | `auto`             | `ask` makes every app ask before its first use. With `auto`, only protected apps and actions ask |
| `VIXI_COMPUTER_HOME`          | `~/.vixi-computer` | Where sockets, approvals, the log, the driver and the app live (mode `0700`)                     |
| `VIXI_SIGN_IDENTITY`          | ad-hoc             | A code-signing identity for the app, so its permissions survive updates                          |
| `VIXI_CUA_DRIVER`             | the pinned release | Another cua-driver binary                                                                        |

To [block an app for good](SECURITY.md#blocked-apps), add it to `~/.vixi-computer/blocked.json` by
id and name: `{ "com.apple.TextEdit": ["TextEdit"] }`.

`node dist/cli.mjs status` shows what works and what is missing. `grants` lists the apps you always
allow, and `revoke <app..>` takes that back.

### If something is wrong

| You see                                                                  | Do this                                                                                                                                                    |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setup_required`                                                         | Run `node dist/cli.mjs setup`. It asks for whatever is missing                                                                                             |
| macOS asks for permission again after an update                          | The app was rebuilt, and macOS treats it as a new one. Run `setup` once. Signing with your own identity (`VIXI_SIGN_IDENTITY`) avoids it                   |
| macOS asks about the "private window picker" while you record the screen | macOS keeps a separate answer for that situation. Choose Allow                                                                                             |
| `user_active`                                                            | You're in another window of the same app, or a step needs the front and you haven't paused. Switch apps or pause, then have the agent go on from that step |
| `mac_locked`                                                             | Unlock the Mac                                                                                                                                             |
| `lease_busy`                                                             | Another agent is working in that window                                                                                                                    |
| `no_visible_change` in a painting app                                    | Some apps don't repaint a canvas that is fully covered. Leave part of the window visible                                                                   |

## Development

```sh
npm run typecheck && npm run format:check
npm test                   # 388 unit tests
npm run build:all          # dist/: server, overlay and app launcher
npm run test:e2e           # 12 end-to-end tests in real macOS apps
```

See [docs/COMPARISON.md](docs/COMPARISON.md#run-it-yourself) for the macOS VM setup and arguments
for `npm run bench` and `npm run bench:schema`.

The end-to-end tests click and type on your desktop, so use a spare Mac or a VM.
[CONTRIBUTING.md](CONTRIBUTING.md) has the setup and what a pull request needs.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE). cua-driver is MIT; see [NOTICE](NOTICE).
