# Vixi Computer Use

Let a coding agent work in background windows on your Mac while you type.

Vixi Computer Use is a local [MCP](https://modelcontextprotocol.io) server for Claude Code, Codex,
Cursor, VS Code, Gemini CLI and other MCP clients. It uses [cua-driver](https://github.com/trycua/cua)
and runs independently of [Vixi](https://tavix.dev) and [Vixi for Chrome](https://github.com/AradHajari/vixi-chrome).

https://github.com/user-attachments/assets/7d2ff36f-e967-49ca-ae2c-0f8dd500d739

_**1× real time** (4 min 13 s). More demos at [tavix.dev/computer](https://tavix.dev/computer#demos)._

- **Keep typing.** Most steps run behind your windows without moving your pointer. Vixi waits for a
  pause before taking focus and won't click or type in another window of your current app.
  [When focus can move](SECURITY.md#what-it-cant-protect).
- **See the next click.** The native macOS overlay draws a red outline and glides a labelled cursor
  into place before clicking. **Take over** and **Stop** sit on the window in 23 languages.
- **Draw like a hand.** One press, the full curve, one release. Paint continuous strokes in
  Krita or model in 3D in Blender.
- **Batch up to 50 steps** across windows and dialogs. Replies usually show only changes.
  Tools and instructions take about 1,450 tokens in v2.0.6 (`o200k_base`).
- **Hand off sensitive steps.** Vixi blocks known password managers and typing in recognised
  password fields. Known terminals, System Settings, Apple Mail and clipboard access always ask.
  Agents are told to hand logins, 2FA and payments to you with `computer_handoff`.
- **Stay local.** It controls only the computer it runs on and opens no port to the network.

## Quick start

Requires macOS 14+, Node.js 22+ and Apple command line tools (`xcode-select --install`).
[Linux](#linux) is experimental. Windows is untested.

```sh
git clone https://github.com/AradHajari/vixi-computer.git
cd vixi-computer
npm ci
npm run build:all
node dist/cli.mjs setup
```

1. **Allow Accessibility and Screen Recording.** `setup` downloads the pinned
   cua-driver and builds **Vixi Computer Use.app** in `~/.vixi-computer`.
2. **Run `node dist/cli.mjs install`.** It prints MCP JSON and commands with your paths
   without changing settings. Run the Claude Code or Codex command, or paste the JSON into
   another client's MCP settings.

   ```sh
   claude mcp add --scope user vixi-computer -- /path/to/node /path/to/vixi-computer/dist/cli.mjs mcp
   codex mcp add vixi-computer -- /path/to/node /path/to/vixi-computer/dist/cli.mjs mcp
   ```

   In T3 Code or Vixi, use **Settings → Tools** or close the app and run
   `node dist/cli.mjs install --write` to edit its settings.

3. **Try it.** _"Open Calculator in the background and work out 128 × 64."_

**Update when agents are idle.** `setup` stops the daemon. Reconnect your MCP client afterwards.

```sh
git pull && npm ci && npm run build:all && node dist/cli.mjs setup
```

**To uninstall**, remove the server from your MCP client, run `node dist/cli.mjs stop`, delete
`~/.vixi-computer` and remove Vixi Computer Use from **System Settings → Privacy & Security**.

## See it work

A script types in TextEdit with random pauses while agents work unattended. Only waits before
the first call and after the last are trimmed.

| Demo                                  | Model             |      Length | Tokens | API cost |
| ------------------------------------- | ----------------- | ----------: | -----: | -------: |
| [Spreadsheet](#spreadsheet)           | Gemini Helium     |  4 min 13 s |  1.74M |    $0.46 |
| [The Starry Night](#the-starry-night) | Gemini Helium     | 18 min 21 s |  2.80M |    $0.86 |
| [Bearing housing](#bearing-housing)   | Claude Sonnet 5.6 | 16 min 14 s |  9.97M |    $2.31 |

Costs use December 22, 2026 list prices for [Gemini](https://aistudio.google.com/docs/pricing)
and [Claude](https://platform.claude.com/docs/en/about-claude/pricing). The models reread the
conversation each call, with 92–98% of input cached.

### Spreadsheet

**27 calls, 22 of them batches.** Gemini enters sales from a PDF and costs from a whiteboard
photo in LibreOffice Calc. It adds revenue, profit and margin formulas, sorts and formats the
table, inserts a titled chart and saves. This is the video at the top.

### The Starry Night

**682 brush strokes in 29 calls.** Gemini studies Van Gogh's painting in Preview and paints it
in [Krita](https://krita.org).

[![Gemini Helium paints The Starry Night in Krita](docs/media/painting-demo.gif)](https://tavix.dev/computer#demos)

_**60× speed.** [Full video in real time](https://tavix.dev/computer#demos)._

### Bearing housing

**671 steps in 88 calls, 80 of them batches.** From our drawing, Claude models a plate, boss,
bearing seat, bore, two sets of holes, four ribs and bolts in [Blender](https://www.blender.org).
It adds materials and a camera, then renders. Blender exposes no controls to macOS, so Claude
works from screenshots with mouse and keyboard. We ruled out scripts and add-ons.

[![Claude Sonnet 5.6 models a bearing housing from a drawing](docs/media/housing-demo.gif)](https://tavix.dev/computer#demos)

_**60× speed.** [Full video in real time](https://tavix.dev/computer#demos)._

The finished part passed **18/18 [checks](scripts/demo/housing-check.py)**, including hole sizes
and bolt placement in counterbores.

## Benchmark

December 22, 2026, on Vixi 2.0.0, the last version with a full run. Gemini Helium ran four tasks
three times with each tool, all allowed to take focus. It's one model and few trials, and we
wrote the tasks.

| Median per trial unless noted     | Vixi 2.0.0 | cua-driver 0.83.0 | Peekaboo 4.10.0 |
| --------------------------------- | ---------: | ----------------: | --------------: |
| Trials passed                     |      12/12 |             12/12 |           12/12 |
| Time                              |   **66 s** |             112 s |           169 s |
| Calls                             |    **9.5** |                18 |              36 |
| Tokens                            |   **238k** |              891k |          1,922k |
| API cost                          |  **$0.13** |             $0.25 |           $0.42 |
| Trials losing focus               |   **6/12** |             12/12 |           12/12 |
| Total time your window lost focus |   **23 s** |           1,134 s |         1,909 s |

### Who keeps the keyboard during nonstop typing?

| Separate typing test          |            Vixi 2.0.0 |       cua-driver |         Peekaboo |
| ----------------------------- | --------------------: | ---------------: | ---------------: |
| **User keystrokes preserved** |             **99.7%** |              47% |              22% |
| Keystrokes lost               |                  0.3% |              53% |              78% |
| Tasks finished                | 0/3 (yielded to user) | 3/3 (took focus) | 3/3 (took focus) |

A script typed three keys a second without pausing, so Vixi never got a chance to choose the
export format. The other tools took focus, costing the typist over half their input.

[Per-task results](docs/COMPARISON.md) · [Grading scripts](bench/tasks.mjs) ·
[Method and limits](docs/COMPARISON.md#method) · [Alternatives](docs/COMPARISON.md#which-one-to-use)

## Staying in control

| On the window | What happens              | Resume with           |
| ------------- | ------------------------- | --------------------- |
| **Stop**      | Pauses work for 2 minutes | **Let Vixi continue** |
| **Take over** | Yours for 15 minutes      | **Hand back to Vixi** |
| **Your turn** | Finish the requested step | **Continue**          |

Stop and Take over don't undo input already sent. Stop everything with
`node dist/cli.mjs stop`.

The bar shrinks to a dot. Hover over it to reopen the bar. After 15 seconds idle the outline
fades. After 90 the overlay disappears. Labels follow your Mac's language.

## Tools

| Tool                 | Use                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `computer_list`      | List windows by app                                                                                                 |
| `computer_observe`   | Read up to 6 windows as outlines with refs, matches or changes. Optional screenshots                                |
| `computer_act`       | Click (single, double, triple or right), type, press keys, set values, use menus, scroll, drag, hover, draw or wait |
| `computer_app`       | Launch in the background and read, focus, quit or force-quit (`kill` always asks)                                   |
| `computer_clipboard` | Read or write with approval                                                                                         |
| `computer_handoff`   | Wait for your help                                                                                                  |
| `computer_session`   | Check computer and leases, release windows or stop                                                                  |

```text
window 165 "Q3 profit.ods" (LibreOffice)
A2 "Sourdough" | B2 "4.50" | C2 "412"
combobox e20 "Name Box" = "A1"

computer_act { window_id: 165, steps: [{ tool: "type", ref: "D2", text: "=B2*C2\n" }] }

window 165 "Q3 profit.ods" (LibreOffice), changes:
~ D2 "1854"
~ combobox e20 "Name Box" = "D3"
```

MCP annotations mark the read-only tools. Vixi rejects unknown fields, invalid steps and
batches over 50 steps before anything runs, and says what to fix.

## Configuration

| Variable                      | Default            | Use                                         |
| ----------------------------- | ------------------ | ------------------------------------------- |
| `VIXI_COMPUTER_APPROVAL_MODE` | `auto`             | `ask` prompts for ordinary apps too         |
| `VIXI_COMPUTER_HOME`          | `~/.vixi-computer` | Sockets, approvals, log, driver and app     |
| `VIXI_SIGN_IDENTITY`          | ad-hoc             | Sign the app so permissions survive updates |
| `VIXI_CUA_DRIVER`             | pinned release     | Override driver binary                      |

[Block apps](SECURITY.md#blocked-apps) in `~/.vixi-computer/blocked.json`.

```sh
node dist/cli.mjs status            # Check setup
node dist/cli.mjs grants            # List permanent approvals
node dist/cli.mjs revoke <app..>    # Remove approvals
```

<a name="if-something-is-wrong"></a>

## Troubleshooting

| Symptom                                  | Fix                                                             |
| ---------------------------------------- | --------------------------------------------------------------- |
| `setup_required`                         | Run `node dist/cli.mjs setup`                                   |
| Permissions reset after update           | Rerun `setup`. Set `VIXI_SIGN_IDENTITY` before future rebuilds  |
| "Private window picker" during recording | Choose Allow. macOS remembers this separately                   |
| `user_active`                            | Switch to another app or pause typing, then resume at that step |
| `mac_locked`                             | Unlock your Mac                                                 |
| `lease_busy`                             | Wait for the other agent to finish                              |
| `no_visible_change` while painting       | Leave some canvas visible. Covered windows may skip repaints    |

## More than one computer

Install Vixi and run your agent on each machine. In T3 Code, select the linked computer, then
add the server under **Settings → Tools**. Pin the MCP entry to `computer` from
`node dist/cli.mjs status`.

```sh
node /path/to/vixi-computer/dist/cli.mjs mcp --device studio.local
```

If the name doesn't match, Vixi exits before touching the desktop. **This isn't a security
check.** Hostnames can repeat. Use unique names and update entries after renaming.

After switching, run `computer_session` with `action: "status"` and relist windows.
Approvals, window IDs and refs don't carry over. Open approval links on the requesting computer.

## Linux

<details>
<summary>Experimental setup and limits</summary>

Use an active, unlocked X11 desktop with AT-SPI, `loginctl` and system Python 3 with
[AT-SPI bindings](native/linux/check-window.py) (`python3-gi` and `gir1.2-atspi-2.0` on Ubuntu).

- No overlay or pen. One window per process. Ambiguous windows block reading and typing.
- **GTK** can misidentify single-line fields as passwords. Fill those yourself.
- **Qt** requires a text field ref for typing and a focused, accessible, editable field for keys.
- **Mixed forms** with read-only or inaccessible editing controls may require manual entry.
- **Wayland** exposes only X11 apps through XWayland. Some keys and app commands are refused.
  Full-screen captures are disabled because native windows can't be checked.

</details>

<a name="how-it-works"></a>

## Learn more

- [Architecture](docs/ARCHITECTURE.md) · [focus and keyboard](docs/ARCHITECTURE.md#4-focus-and-your-keyboard)
- [Security and approvals](SECURITY.md)
- [Protocol reference](docs/PROTOCOL.md)
- [Benchmark and alternatives](docs/COMPARISON.md)

## Development

[Builds and checks](CONTRIBUTING.md) · [Run benchmarks](docs/COMPARISON.md#run-it-yourself)

**End-to-end tests take over your desktop.** Use a spare Mac or VM.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE). cua-driver uses MIT. See [NOTICE](NOTICE).
