# Protocol

Wire interfaces between the MCP server, the local daemon, the OS driver, and the macOS overlay.

## 1. MCP stdio (`vixi-computer mcp`)

Newline-delimited JSON-RPC 2.0 on stdin/stdout (MCP `2025-11-25`, older versions accepted).

- `initialize` → returns `capabilities: { tools: {} }`, `serverInfo`, and concise `instructions`.
  Does **not** start the daemon eagerly so `initialize` and `tools/list` answer in ~1 ms.
- `tools/list` → returns all 8 `computer_*` tools with full MCP annotations (`title`,
  `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
- `tools/call` → validates arguments locally, connects to (or starts with a sanitized environment)
  the daemon, and forwards `tool.call`.
- `notifications/cancelled` → forwards `stop { threadId }` to the daemon to abort in-flight work.
- `elicitation/create` (server → client) → used when the MCP host supports elicitation and an
  action returns `status: "consent_required"`. Hosts without elicitation receive a one-time
  loopback consent URL (`http://127.0.0.1:<ephemeral>/?t=<48-hex>`).

## 2. Local daemon socket (`vixi-computer serve`)

Newline-delimited JSON over `~/.vixi-computer/daemon.sock` (mode `0600` inside a `0700` directory;
`\\.\pipe\vixi-computer` on Windows). Maximum line buffer: 4 MiB server-side, 32 MiB client-side.

### Requests (`{ id, method, params? }`)

| Method               | Params                   | Returns                                                                  |
| -------------------- | ------------------------ | ------------------------------------------------------------------------ |
| `health`             | —                        | `HealthReport` (`platform`, `driverVersion`, `ok`, `missing`, `actions`) |
| `tool.call`          | `{ name, args, caller }` | `ToolOutcome`                                                            |
| `consent.list`       | —                        | `ConsentRequest[]`                                                       |
| `consent.respond`    | `{ requestId, scope }`   | `{ ok: boolean }` (`scope`: `once` \| `session` \| `always` \| `deny`)   |
| `stop`               | `{ threadId? }`          | `{ cancelled, released }`                                                |
| `stream.subscribe`   | `{ windowId, maxFps? }`  | `{ streamId }`                                                           |
| `stream.unsubscribe` | `{ streamId }`           | `{ ok: true }`                                                           |
| `stream.ack`         | `{ streamId, seq }`      | `{ ok: true }`                                                           |
| `audit.tail`         | `{ limit? }`             | recent entries from `audit.jsonl` (max 500)                              |
| `grants.list`        | —                        | sorted `appId[]` with standing `always` grants                           |
| `grants.revoke`      | `{ appIds }`             | `{ revoked: number }`                                                    |
| `shutdown`           | —                        | `{ ok: true }` (drains `stop()`, closes driver/overlay, exits)           |

### Server-pushed events (`{ event, ... }`)

| Event          | Payload                                                                          |
| -------------- | -------------------------------------------------------------------------------- |
| `frame`        | `{ frame: { streamId, seq, windowId, width, height, mime, data, cursor?, at } }` |
| `consent`      | `{ request: ConsentRequest }`                                                    |
| `stream.ended` | `{ streamId }`                                                                   |

### `ToolOutcome` statuses

Every tool call returns a discriminated union on `status`:

- `ok` — `{ status: "ok", result }`
- `setup_required` — missing driver or OS permissions (`accessibility`, `screen_recording`, `display`) with deep links
- `consent_required` — waiting for user approval (`requestId`, `appId`, `reason`)
- `not_found` — no running app/window matched
- `blocked` — permanently blocked app or user-declined app
- `handoff` — password field detected or agent requested human takeover
- `error` — `{ status: "error", code, message }` with `code` in:
  `invalid`, `background_unavailable`, `no_visible_change`, `lease_busy`, `user_active`,
  `stale_observation`, `stopped`, `driver_error`.

## 3. Native macOS overlay (`vixi-overlay`)

Newline-delimited JSON on stdin/stdout between the daemon and the Swift helper.

### Daemon → `vixi-overlay`

- `{"op":"attach","windowId":123,"app":"Calculator","note":"Clicking","threadId":"..."}`
- `{"op":"cursor","windowId":123,"x":80,"y":120,"toX":160,"toY":120,"action":"click","label":"Clicking"}`
- `{"op":"note","windowId":123,"note":"Inspecting window"}`
- `{"op":"detach","windowId":123}`
- `{"op":"detach_all"}`

### `vixi-overlay` → Daemon

- `{"event":"action","action":"stop","windowId":123,"threadId":"..."}` — cancels the agent without changing focus.
- `{"event":"action","action":"take_control","windowId":123,"threadId":"..."}` — cancels the agent and brings the window forward for the user.
- `{"event":"window_closed","windowId":123}` — target window disappeared; daemon clears overlay tracking.
