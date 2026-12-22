# Vixi Computer Use compared with other computer-use MCP servers

Measured on 2026-12-21 on an Apple Silicon MacBook Pro (`darwin-arm64`) with the scripts in
[`bench/`](../bench) (raw results in [`bench/results/`](../bench/results)). Rerun them with
`npm run bench:schema` and `npm run bench:windows`. Competitor versions are pinned in the scripts.

## Tool-list overhead (every model request)

| Server                                 | Tools in `tools/list` | Tool-list tokens (`o200k_base`) | MCP annotations | Background per-window input          |
| -------------------------------------- | --------------------: | ------------------------------: | --------------: | ------------------------------------ |
| **Vixi Computer Use 1.0.0**            |                     8 |                       **1,590** |       **8 / 8** | Yes (0 focus steals)                 |
| `cua-driver 0.77.1 (mcp)`              |                     4 |                           1,725 |           0 / 4 | Yes                                  |
| `mac-use-mcp@1.1.1`                    |                    18 |                           2,935 |         18 / 18 | Partial (accessibility + foreground) |
| `cua-driver 0.77.1 (mcp --legacy-mcp)` |                    63 |                          33,778 |         63 / 63 | Yes                                  |
| `computer-use-mcp@2.0.0`               |                     1 |                             874 |           1 / 1 | No (full-screen pointer/keyboard)    |

Tokens are counted with the public `o200k_base` tokenizer (`js-tiktoken`) across tool names,
descriptions, input schemas, and `initialize.instructions` so the numbers compare payload sizes
neutrally rather than any one provider's billing.

`vixi-computer` keeps the fixed tool-list prompt **21.2× smaller** than raw `cua-driver --legacy-mcp`
(1,590 vs 33,778 tokens) and **1.85× smaller** than `mac-use-mcp` (2,935 tokens), while annotating
every tool (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so MCP hosts can
distinguish reads from writes.

## Window observations: screenshot payload & AX tokens

Measured on three real native macOS apps launched in the background (`Calculator`, `Clock`, and
3D `Chess`) on the same MacBook Pro, sampling `lsappinfo front` across launches, observations, and
workflows (**0 frontmost-app changes**):

| Native App            | Vixi default JPEG (KB) | Raw `cua-driver` PNG (KB) |      JPEG savings | Vixi full AX (tokens) | Vixi `query` (tokens) | Vixi diff `since:"latest"` (tokens) |
| --------------------- | ---------------------: | ------------------------: | ----------------: | --------------------: | --------------------: | ----------------------------------: |
| Calculator            |                     29 |                        88 |      3.0× smaller |                   893 |                   445 |                                 138 |
| Clock                 |                     80 |                       290 |      3.6× smaller |                   928 |                   283 |                                 138 |
| Chess (3D board)      |                    116 |                     1,683 | **14.5× smaller** |                 1,609 |                   775 |                                 139 |
| **Total (3 windows)** |             **225 KB** |              **2,061 KB** |  **9.2× smaller** |             **3,430** |             **1,503** |                             **415** |

Notes on reading the table fairly:

- Vixi's full AX text is ~80 tokens larger than raw `cua-driver` text on the same window (e.g., 893
  vs 814 on Calculator) because Vixi wraps every observation in `<screen_text untrusted="true">`
  with an explicit prompt-injection warning and structured metadata.
- Using `query` cuts AX tokens by **2.3×** (3,430 → 1,503), and re-reading with `since: "latest"`
  cuts AX tokens by **8.3×** (3,430 → 415).
- Defaulting to 1280 px JPEG (q=75) cuts screenshot transfer size by **9.2×** overall (and up to
  **14.5×** on textured 3D windows like Chess) while leaving `high_res: true` one flag away for
  fine pixel work.

## Action batching speed & round trips

Compute `12 × 34 = 408` in macOS Calculator in the background (median of 3 runs on Apple Silicon,
**0 focus steals**):

| Mode                                                                              | MCP round trips | Median wall time | Result text tokens |
| --------------------------------------------------------------------------------- | --------------: | ---------------: | -----------------: |
| **Vixi batched** (`computer_act` 6 steps + `look_after: true, screenshot: false`) |           **1** |     **2,031 ms** |              1,612 |
| Unbatched step-by-step (6 `computer_act` + 1 `computer_observe`)                  |               7 |         3,326 ms |              1,460 |

Batching saves **1.3 s** of local IPC/driver overhead and — much more importantly in real agent
runs — eliminates **6 extra LLM turns** (each of which re-sends the full conversation history and
adds several seconds of model latency).

## What Vixi adds over raw drivers

- **Zero initial focus stealing:** launching apps, observing, clicking, typing, and attaching the
  overlay all stay in the background. Your frontmost window and keyboard focus are untouched.
- **Safety boundaries built in:** permanent blocklist for password managers, OS auth prompts, and
  host apps; always-ask gating for terminals, Settings, clipboard, kill, and full-screen;
  password-field typing guard (including click-then-type in the same batch); secret redaction;
  append-only audit log.
- **Multi-agent leases & native overlay:** exclusive per-window leases (`lease_busy` on contention)
  plus a z-ordered, Space-bound macOS overlay with **Take control** and **Stop**.

## Where others are ahead

- **`computer-use-mcp@2.0.0`** pays fewer tool-list tokens per request (874 vs 1,590) by exposing
  one multiplexed screenshot/coordinate tool.
- **Raw `cua-driver`** exposes low-level primitives that Vixi intentionally hides for safety and
  schema brevity: embedded JS scripting (`run_script`), browser CDP attachment, trajectory replay,
  and raw visual-region parsing.
- **`mac-use-mcp`** requires no native binary download on macOS (pure JS/JXA), though it is
  macOS-only and lacks cross-platform support or per-window background ScreenCaptureKit streaming.

## Method notes and limits

- Window observation numbers depend on the exact window size and state on screen; rerun
  `npm run bench:windows` on your own machine to reproduce.
- `bench/windows.mjs` measures Vixi against raw `cua-driver` directly because both run under the
  same granted macOS Accessibility & Screen Recording permissions without prompting TCC for the
  host terminal.
- `bench/windows.mjs` samples the frontmost application via `lsappinfo front` after launches,
  observations, and workflows; it verifies the frontmost app does not change, rather than tracing
  sub-millisecond window-server activation events.
