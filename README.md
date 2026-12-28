# Vixi Computer Use

Let a coding agent work in background windows on macOS, Windows and Linux while you type.

Vixi Computer Use is a local [MCP](https://modelcontextprotocol.io) server for Claude Code, Codex,
Cursor, VS Code, Gemini CLI and other MCP clients. It uses [cua-driver](https://github.com/trycua/cua)
and runs independently of [Vixi](https://tavix.dev) and [Vixi for Chrome](https://github.com/AradHajari/vixi-chrome).

https://github.com/user-attachments/assets/7d2ff36f-e967-49ca-ae2c-0f8dd500d739

_**1× real time** (4 min 13 s). More demos at [tavix.dev/computer](https://tavix.dev/computer#demos)._

- **Keep typing.** Most steps run behind your windows without moving your pointer or stealing your
  keyboard. On Windows and Linux, foreground escalation is disabled by default so Vixi never
  steals your cursor or focus. On macOS, Vixi waits for a pause before borrowing focus and won't
  click or type in another window of your current app.
  [When focus can move](SECURITY.md#what-it-cant-protect).
- **See the next click.** Native overlays on macOS (AppKit), Windows (Direct2D/DirectWrite) and
  Linux (GTK3/Cairo) draw a red outline and glide a labelled cursor into place before acting.
  **Take over** and **Stop** sit on the window in 23 languages.
- **Watch it live in the chat.** In T3 Code, Vixi and other clients with MCP Apps, a card shows the
  real window as the agent works in it on macOS and Windows.
  [How it works](docs/ARCHITECTURE.md#9-live-preview).
- **Draw and edit without stealing input.** Paint continuous strokes in Krita, build spreadsheets
  in LibreOffice Calc, or model in 3D in Blender. Cross-platform zero-interference bridges for
  Krita (`pykrita`) and LibreOffice Calc (UNO) let Vixi paint and edit live on Windows and Linux
  without moving your mouse or taking focus.
- **Batch up to 50 steps** across windows and dialogs. Replies usually show only changes.
  Tools and instructions take about 1,450 tokens in v2.1.0 (`o200k_base`).
- **Hand off sensitive steps.** Vixi blocks known password managers, OS lock/security prompts and
  typing in recognised password fields across macOS, Windows and Linux. Known terminals, system
  settings, mail clients and clipboard access always ask. Agents are told to hand logins, 2FA and
  payments to you with `computer_handoff`.
- **Stay local.** It controls only the computer it runs on and opens no port to the network.

## Quick start

Works on **macOS 14+**, **Windows 10/11** and **Linux** (X11 and Wayland/XWayland) with Node.js 22+.

- **macOS:** Apple command line tools (`xcode-select --install`).
- **Windows:** Rust toolchain (`rustup` / `cargo`) to build `vixi-helper.exe` and `vixi-overlay.exe`.
- **Linux:** System Python 3 with GTK3/Cairo and AT-SPI bindings (`python3-gi`, `python3-gi-cairo`,
  `gir1.2-gtk-3.0`, `gir1.2-atspi-2.0`, `libxss1` on Ubuntu/Debian).

```sh
git clone https://github.com/AradHajari/vixi-computer.git
cd vixi-computer
npm ci
npm run build:all
node dist/cli.mjs setup
```

1. **Finish platform setup.** `setup` downloads the pinned `cua-driver` into `~/.vixi-computer`.
   On macOS it also builds **Vixi Computer Use.app** and prompts for Accessibility and Screen
   Recording. On Windows and Linux, `npm run build:all` builds and bundles the native helpers,
   overlays and app bridges into `dist/`.
2. **Run `node dist/cli.mjs install`.** It prints MCP JSON and commands with your paths
   without changing settings. Run the Claude Code or Codex command, or paste the JSON into
   another client's MCP settings.

   ```sh
   claude mcp add --scope user vixi-computer -- /path/to/node /path/to/vixi-computer/dist/cli.mjs mcp
   codex mcp add vixi-computer -- /path/to/node /path/to/vixi-computer/dist/cli.mjs mcp
   ```

   In T3 Code or Vixi, add it under **Settings → Tools → Add server**: `node` as the command, and
   `/path/to/vixi-computer/dist/cli.mjs` and `mcp` as its arguments. Or close the app and run
   `node dist/cli.mjs install --write`.

   With [Vixi for Chrome](https://github.com/AradHajari/vixi-chrome) 1.5 or later, one server can
   have both, and tabs and windows share one live card:

   ```sh
   claude mcp add --scope user vixi-computer -- /path/to/node /path/to/vixi-computer/dist/cli.mjs mcp --chrome /path/to/vixi-chrome/dist-mcp/index.mjs
   ```

   Remove the separate `vixi-chrome` server from your client then, or the agent has every browser
   tool twice and you see two cards.

3. **Try it.** _"Open Calculator in the background and work out 128 × 64."_

**Update when agents are idle.** `setup` stops the daemon. Reconnect your MCP client afterwards.

```sh
git pull && npm ci && npm run build:all && node dist/cli.mjs setup
```

**To uninstall**, remove the server from your MCP client, run `node dist/cli.mjs stop`, delete
`~/.vixi-computer`, and on macOS remove Vixi Computer Use from **System Settings → Privacy & Security**.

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
fades. After 90 the overlay disappears. Labels follow the system's language.

## Watch it live

On macOS and Windows, T3 Code and Vixi show the window your agent is in, right in the chat: the real
picture, with Vixi's border, cursor and bar. Several windows make a stack. Take over, and the picture
goes from the card. There is nothing to set up. It works with Codex, and with Claude Code 2.1.301 or
later. Not on Linux yet. **[See it on macOS and Windows](https://tavix.dev/computer#live).**

When you see neither the chat nor that window, a small floating window has the same picture. Click it to
bring the real one to the front. **×** hides it for this reply. Turn it off for good with a right-click or
`node dist/cli.mjs float off`. It stays away while you share or record the screen, as far as Vixi can
tell: some recorders don't show themselves. If your chat is in a browser, it may also stay away while a
see-through window covers that browser.

On Windows 10, the system draws a yellow border around a window while its picture is taken.

[How it works](docs/ARCHITECTURE.md#9-live-preview) · [Who can see it](SECURITY.md#the-live-preview)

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

| Variable                      | Default            | Use                                                                    |
| ----------------------------- | ------------------ | ---------------------------------------------------------------------- |
| `VIXI_COMPUTER_APPROVAL_MODE` | `auto`             | `ask` prompts for ordinary apps too                                    |
| `VIXI_COMPUTER_SHARED_FLOAT`  | `0` (off)          | `1` shows the floating window in recordings. Run `stop` to apply it    |
| `VIXI_COMPUTER_HOME`          | `~/.vixi-computer` | Sockets, approvals, log, driver, bridges and app                       |
| `VIXI_COMPUTER_SOCKET`        | auto               | Override daemon socket or Windows named pipe (`\\.\pipe\...`)          |
| `VIXI_ALLOW_FOREGROUND`       | `0` (off)          | Opt in to guarded foreground `SendInput` fallback on Windows (`1`)     |
| `VIXI_CALC_UNO_PIPE`          | auto               | Connect to a LibreOffice Calc UNO pipe for background spreadsheet work |
| `VIXI_CALC_SAVE_DIR`          | `~/Desktop`        | Approved destination folder for `.ods` saves via the Calc UNO bridge   |
| `VIXI_SIGN_IDENTITY`          | ad-hoc             | Sign the macOS app so permissions survive updates                      |
| `VIXI_CUA_DRIVER`             | pinned release     | Override driver binary                                                 |

[Block apps](SECURITY.md#blocked-apps) in `~/.vixi-computer/blocked.json`.

```sh
node dist/cli.mjs status            # Check setup
node dist/cli.mjs grants            # List permanent approvals
node dist/cli.mjs revoke <app..>    # Remove approvals
node dist/cli.mjs float off         # No floating window (float on brings it back)
```

<a name="if-something-is-wrong"></a>

## Troubleshooting

| Symptom                                  | Fix                                                             |
| ---------------------------------------- | --------------------------------------------------------------- |
| `setup_required`                         | Run `node dist/cli.mjs setup`                                   |
| Permissions reset after update           | Rerun `setup`. Set `VIXI_SIGN_IDENTITY` before future rebuilds  |
| "Private window picker" during recording | Choose Allow. macOS remembers this separately                   |
| `user_active`                            | Switch to another app or pause typing, then resume at that step |
| `mac_locked` / `desktop_locked`          | Unlock your computer                                            |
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

## Windows & Linux

### Windows

- **Native helper & overlay:** `npm run build:all` compiles [vixi-helper.exe](native/platform/windows-helper/src/main.rs)
  and [vixi-overlay.exe](native/platform/windows-overlay/src/main.rs) as GUI-subsystem Rust binaries
  (`#![windows_subsystem = "windows"]`, Per-Monitor DPI V2, Direct2D/DirectWrite) so Windows 11
  never pops console/Terminal windows or steals focus.
- **Zero cursor/keyboard steal by default:** Vixi uses UIA semantic actions, child-HWND
  `PostMessageW` strokes, and app bridges, keeping foreground `SendInput` disabled unless you
  explicitly opt in with `VIXI_ALLOW_FOREGROUND=1`.
- **Fail-closed safety:** Desktop lock detection (`WTSConnectState` + `WTSSessionInfoEx` +
  `OpenInputDesktop`), `GetGUIThreadInfo` + UIA password detection, Z-order `coverAt`, and
  Windows-specific blocked/protected app lists (`LockApp`, `LogonUI`, `Windows Security`,
  `Windows Terminal`, `regedit`, `Task Manager`, `Outlook`).
- **Krita & LibreOffice Calc bridges:** Install [native/bridges/krita/](native/bridges/krita/) into
  `%APPDATA%\krita\pykrita` (and enable `vixi_bridge` in `kritarc`) for live background painting,
  or launch Calc with `--accept=pipe,name=<pipe>;urp;StarOffice.ComponentContext` and set
  `VIXI_CALC_UNO_PIPE` for live background spreadsheet editing and charts.

### Linux

- **Native helper & overlay:** Runs [vixi_linux_helper.py](native/linux/vixi_linux_helper.py)
  (persistent stdio NDJSON with AT-SPI2 focus/privacy/password probes, `loginctl` fail-closed lock
  detection, X11 `XScreenSaverQueryInfo` / Mutter idle tracking and `_NET_CLIENT_LIST_STACKING`
  `coverAt`) alongside the GTK3/Cairo [vixi_linux_overlay.py](native/linux/vixi_linux_overlay.py).
- **Zero cursor/keyboard steal by default:** Foreground escalation is off; standard UI/text work
  uses AT-SPI2 and `cua-driver`, and the same Krita and LibreOffice Calc bridges work on both X11
  and Wayland.
- **Safety limits:** One window per process for `cua-driver` accessibility isolation; ambiguous
  windows block reading and typing. On Wayland, `cua-driver` exposes XWayland windows and
  full-screen captures remain disabled.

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

[MIT](LICENSE). cua-driver uses MIT too. See [NOTICE](NOTICE).
