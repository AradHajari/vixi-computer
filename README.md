# Vixi Computer Use

Let coding agents operate **native desktop apps** through MCP, **in the background**, without
stealing your mouse or keyboard focus.

It is a lightweight local MCP server, a single-user background daemon, and a z-ordered native macOS
overlay built on [cua-driver](https://github.com/trycua/cua) (MIT). Any MCP client (Claude Code,
Codex, Cursor, VS Code, Gemini CLI, T3 Code, ...) gets 8 focused `computer_*` tools that inspect
and drive native apps per-window while you keep working in yours. It is part of
[Vixi](https://tavix.dev), and works on its own.

[![Gemini Helium paints a Starry Night landscape in native macOS Freeform with Vixi Computer Use](docs/media/paint-starry-night.gif)](https://tavix.dev/computer)

- **Zero initial focus stealing.** Launching apps, reading accessibility trees, clicking, typing,
  invoking menus, drawing, and attaching the overlay all stay in the background. Your active window
  and keyboard focus stay untouched (`0` focus steals across every benchmark and demo).
- **You stay in control — exact visual parity with Vixi for Chrome.** On macOS, a Space-bound,
  z-ordered `#ef4036` red border, lockstep-synced gradient cursor (`#00b8aa → #5b4ff5 → #9d90ff`)
  with action label pills and click ripples, and an auto-compacting **Take control / Stop** dock
  pill attach directly to each target window — never floating above your active window.
- **6 / 6 on our real macOS task suite.** Tested head-to-head with Gemini Helium across Excel
  (`.xlsx` live formulas in LibreOffice Calc), native canvas painting (Freeform), Scientific
  Calculator, TextEdit file saves, 3D Chess, and a native `NSSecureTextField` password-guard check
  ([full head-to-head results & caveats](docs/COMPARISON.md)).
- **Built for token efficiency.** 8 annotated tools cost **1,590 tokens** per request (vs. 33,778
  for raw `cua-driver --legacy-mcp`). Default 1280 px JPEG screenshots are **9.2× smaller** than
  raw PNGs (up to **14.5×** on 3D windows), `query` and `since: "latest"` diff reads cut AX text up
  to **8.3×**, and `computer_act` batches up to 25 steps + `look_after` into one round trip.
- **Hardened for a real desktop.** Password managers, OS auth prompts, and host apps are
  permanently blocked; password fields trigger a human handoff (even on click-then-type inside a
  batch); terminals, System Settings, clipboard, kill, and full-screen always ask; secrets are
  redacted from screen text and clipboard reads; the daemon runs with a sanitized environment on a
  `0600` Unix socket ([SECURITY.md](SECURITY.md)).

## See it work

Full uncut videos: **[tavix.dev/computer](https://tavix.dev/computer)**. Every demo was driven live
by **Gemini Helium** completely in the background and recorded with
[`scripts/demo.mjs`](scripts/demo.mjs), which subscribes to the local daemon's per-window stream
and live cursor telemetry without ever capturing the rest of your desktop.

**Paint a Starry Night landscape in native macOS Freeform** (424 s real time; preview above at 6×).
Gemini Helium paints 20 strokes (crescent moon + halos, swirling sky currents, stars, cypress tree,
rolling hills, church steeple, and cottages) completely in the background (`foreground: false` on
every call), visually inspects its own canvas, switches to the Eraser to clean up a stray line, and
switches back to Pen.

**Build an Excel `.xlsx` budget with live formulas in LibreOffice Calc** (157 s real time; preview
below at 4×). Gemini Helium fills all 30 cells (`A1:E6`) with 12 live Excel formulas (`=B2+C2`,
`=C2-B2`, `=SUM(...)`), handles LibreOffice's hidden `"Use Excel 2007 Format"` confirmation dialog,
and saves the verified `.xlsx` workbook to disk — `foreground: false` on every call.

![Gemini Helium builds an Excel .xlsx budget with live formulas in LibreOffice Calc](docs/media/excel-budget.gif)

Additional uncut demos (`chess-demo.gif`, `calc-report-demo.gif`) are also in
[`docs/media/`](docs/media/) and on **[tavix.dev/computer](https://tavix.dev/computer)**.

## Quick start

Requirements: macOS 13+ (or Linux / Windows), Node.js 22+. On macOS, Xcode Command Line Tools
(`swiftc`) are optional and build the native window overlay.

```sh
git clone https://github.com/AradHajari/vixi-computer.git
cd vixi-computer
npm ci
npm run build:all                  # dist/cli.mjs + dist/vixi-overlay (macOS)
node dist/cli.mjs fetch-driver     # downloads pinned cua-driver 0.77.1 (SHA-256 verified)
```

1. **Grant OS permissions (macOS):** open System Settings → Privacy & Security and enable **Vixi
   Computer Use** under **Accessibility** and **Screen & System Audio Recording**. Check readiness
   with `node dist/cli.mjs status`.
2. **Register the MCP server** with your client (or run `node dist/cli.mjs install`):

   ```sh
   # Claude Code
   claude mcp add --scope user vixi-computer -- node /absolute/path/to/vixi-computer/dist/cli.mjs mcp
   # Codex
   codex mcp add vixi-computer -- node /absolute/path/to/vixi-computer/dist/cli.mjs mcp
   ```

   Any other MCP client:

   ```json
   {
     "mcpServers": {
       "vixi-computer": {
         "command": "node",
         "args": ["/absolute/path/to/vixi-computer/dist/cli.mjs", "mcp"]
       }
     }
   }
   ```

3. **Run an agent:** ask your agent to inspect or operate a native app (e.g. _"open Calculator in
   the background and compute 128 × 64"_).

### If something is wrong

| You see                                                 | Do this                                                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `setup_required` (`driver`)                             | Run `node dist/cli.mjs fetch-driver`.                                                                |
| `setup_required` (`accessibility` / `screen_recording`) | Enable **Vixi Computer Use** in macOS Privacy & Security → Accessibility and Screen Recording.       |
| `lease_busy`                                            | Another agent holds that window. Wait or ask it to call `computer_session { action: "release" }`.    |
| `user_active`                                           | An app needed a foreground fallback while you were typing or moving the mouse; pause 1.5 s or retry. |
| `stale_observation`                                     | Call `computer_observe` on the window right before typing (`<= 30 s`).                               |

## Tools

| Tool                 | What it does                                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computer_list`      | List apps and windows the agent is allowed to work with                                                                                                                                                              |
| `computer_observe`   | Inspect one window in the background: compact AX outline + optional 1280 px JPEG (`query`, `since: "latest"`, `screenshot: false`, `high_res: true`, or `full_screen: true`)                                         |
| `computer_act`       | Run 1–25 batched steps (`click`, `double_click`, `right_click`, `type_text`, `set_value`, `press_key`, `hotkey`, `scroll`, `drag`, `move_cursor`, `invoke_menu`) in the background, with optional `look_after: true` |
| `computer_draw`      | One continuous pen-down stroke from a polyline or Bézier `control_points`; fails with `no_visible_change` if pixels did not change                                                                                   |
| `computer_app`       | Launch (background), focus, quit, or force-kill an app (`kill` always asks)                                                                                                                                          |
| `computer_clipboard` | Read or write the system clipboard (always asks; reads are redacted)                                                                                                                                                 |
| `computer_handoff`   | Hand control to the user for passwords, 2FA, payments, CAPTCHAs, or OS prompts                                                                                                                                       |
| `computer_session`   | `status` (leases & pending consent), `release` (free windows & overlays), `stop` (cancel in-flight work)                                                                                                             |

All 8 tools ship full MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`).

## How it works

```
MCP client ──stdio──▶ cli.mjs mcp ──0600 Unix socket──▶ daemon (serve)
                                                          ├─ cua-driver (pinned SHA-256): AX, ScreenCaptureKit, background input
                                                          └─ vixi-overlay (macOS Swift): z-ordered border, cursor, Stop / Take control
```

- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**: one batched action followed end to end, why the
  overlay never steals focus, and how leases and foreground fallback work.
- **[docs/PROTOCOL.md](docs/PROTOCOL.md)**: MCP stdio, daemon Unix socket, and overlay NDJSON wire
  contracts.
- **[docs/COMPARISON.md](docs/COMPARISON.md)**: MacBook Pro benchmarks against raw `cua-driver`,
  `mac-use-mcp`, and `computer-use-mcp`.
- **[SECURITY.md](SECURITY.md)**: threat model, protections, and explicit limits.

## Configuration

| Variable                      | Default             | Meaning                                                                                                                |
| ----------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `VIXI_COMPUTER_HOME`          | `~/.vixi-computer`  | State directory (`0700`): socket, lock, `grants.json`, `audit.jsonl`, driver                                           |
| `VIXI_COMPUTER_APPROVAL_MODE` | `auto`              | `auto` (routine apps allowed; protected apps, clipboard, kill, full-screen always ask) or `ask` (ask before every app) |
| `VIXI_CUA_DRIVER`             | bundled pin         | Override path to a `cua-driver` binary                                                                                 |
| `VIXI_OVERLAY_BIN`            | `dist/vixi-overlay` | Override path to the macOS overlay binary                                                                              |

Admin commands: `node dist/cli.mjs status`, `grants`, `revoke <appId...>`, `stop`.

## Development

```sh
npm run format:check
npm run typecheck
npm run build:all
npm test                 # unit & security tests (vitest)
npm run test:e2e         # real macOS end-to-end tests against cua-driver
npm run bench:schema     # tool-list token cost vs. other computer-use MCP servers
npm run bench:windows    # real macOS window payload, latency & zero-focus-steal benchmark
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Uses [cua-driver](https://github.com/trycua/cua) (MIT); see [NOTICE](NOTICE).
