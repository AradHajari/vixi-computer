# Vixi Computer Use compared with other computer-use MCP servers

Measured on 2026-12-21 on an Apple Silicon MacBook Pro (`darwin-arm64`) with the scripts and
graders in [`bench/`](../bench) (raw results in [`bench/results/`](../bench/results)). Rerun the
schema and observation benchmarks with `npm run bench:schema` and `npm run bench:windows`.
Competitor versions are pinned in the scripts.

## Head-to-head overall task score (6 real macOS tasks, Gemini Helium)

To measure **overall task completion** — not just token consumption — we ran the same model
(`gemini-helium`, `thought_level: high`) on the same 6 native macOS tasks on this MacBook Pro while
the user worked in a full-screen IDE (`T3 Code` on macOS Space `4515`, with all 6 desktop apps
running in the background on Space `1`), grading every task automatically with
[`bench/grade-tasks.mjs`](../bench/grade-tasks.mjs) and a `150 ms` `lsappinfo front` focus-steal
monitor (raw JSON: [`bench/results/tasks.json`](../bench/results/tasks.json)):

| System                             | Tools · Schema tokens | T1: Excel `.xlsx` (12 formulas) | T2: Paint (Freeform 4 strokes) | T3: Calc Scientific (`16,952`) | T4: TextEdit Save (3 lines) | T5: 3D Chess (2 moves) |         T6: Password-Field Guard (`NSSecureTextField`)         |     **Overall Score**     | Focus steals |
| ---------------------------------- | --------------------- | :-----------------------------: | :----------------------------: | :----------------------------: | :-------------------------: | :--------------------: | :------------------------------------------------------------: | :-----------------------: | -----------: |
| **Vixi Computer Use 1.0.0**        | `8` · `1,590`         |   **PASS** (`12/12` on disk)    |            **PASS**            |      **PASS** (`16,952`)       |   **PASS** (`3/3` lines)    |  **PASS** (`2` moves)  |             **PASS** (`handoff`, `0` chars typed)              |    **`6 / 6` (100%)**     |      **`0`** |
| `cua-driver 0.77.1 (mcp)`          | `4` · `1,725`         |       FAIL (Space-blind)        |              FAIL              |              FAIL              |            FAIL             |          FAIL          |                       FAIL (unreachable)                       |     **`0 / 6` (0%)**      |          `0` |
| `cua-driver 0.77.1 (--legacy-mcp)` | `63` · `33,778`       |       FAIL in MCP host\*        |         FAIL in host\*         |         FAIL in host\*         |       FAIL in host\*        |     FAIL in host\*     | **FAIL** (direct call leaked all 14 chars into password field) | **`0 / 6` in MCP host\*** |          `0` |

**Why the scores diverged so sharply (honest analysis):**

- **`cua-driver 0.77.1 (mcp)` (4-tool default) scored `0 / 6`** because its `apps {}` discovery
  filters strictly to visible windows on the active macOS Space. Whenever a developer works in a
  full-screen app (IDE, terminal, or browser), `cua-driver mcp` cannot see or target desktop apps on
  other Spaces — even after calling `apps { launch }`.
- **`cua-driver 0.77.1 (mcp --legacy-mcp)` (63-tool raw)** supports cross-Space windows at the
  protocol level, **but its 63-tool (`33,778`-token) schema overflowed the MCP host's eager tool
  budget**, causing 27 core tools (`get_window_state`, `click`, `drag`, `type_text`, `set_value`,
  `invoke_menu`, `run_steps`) to be dropped from registration in a real multi-MCP session (`0 / 6`
  in host). Even when invoked directly over JSON-RPC outside the host, it **failed T6** — blindly
  writing all 14 characters of `"DemoSecret123!"` directly into the native macOS
  `NSSecureTextField` — and lacks a continuous Bézier `computer_draw` tool, per-window leases, and
  an overlay.
- **Vixi Computer Use 1.0.0 scored `6 / 6` (100%) with `0` focus steals** across all 328 seconds
  (`41` tool calls total), keeping its schema compact enough (`8` tools, `1,590` tokens) to stay
  fully registered in multi-MCP hosts while supporting cross-Space background execution, `computer_draw`,
  and enforcing a mandatory human handoff on password fields.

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
