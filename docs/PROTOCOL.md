# Protocol

Vixi v2.1.0 uses newline-delimited JSON objects. `?` marks optional fields. Unix sockets use mode
`0600` under `~/.vixi-computer` (`0700`).

| Connection                               | Transport                                   | Limit and overflow behaviour                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [MCP client → `vixi-computer mcp`](#mcp) | stdio                                       | Skip input lines over 4 MiB                                                                                                                                               |
| [Client → daemon](#daemon)               | `daemon.sock` or Windows pipe               | Disconnect above 4 MiB unread requests or 32 MiB per reply or event                                                                                                       |
| Daemon → cua-driver                      | MCP over stdio per session                  | Disconnect above 32 MiB unread output                                                                                                                                     |
| [Daemon → overlay](#overlay)             | stdio                                       | End process above 65,536 UTF-16 code units per event (macOS Swift, Windows Direct2D `vixi-overlay.exe`, Linux GTK3 `vixi_linux_overlay.py`)                               |
| [Daemon → native helper](#native-app)    | `app.sock` (macOS) or stdio (Windows/Linux) | 4 MiB per request including newline, 65,536 UTF-16 code units per reply line, 8 Mi for `look` (macOS `app.sock`, Windows `vixi-helper.exe`, Linux `vixi_linux_helper.py`) |

## MCP

JSON-RPC 2.0. `initialize` echoes the requested `protocolVersion`, default `2025-11-25`.
`initialize`, `ping` and `tools/list` work without the daemon. `tools/call` starts it on demand.

- `mcp --device <hostname>` requires an exact match or exits.
- Each connection owns a session. `VIXI_THREAD_ID` labels its ID without sharing approvals or leases.
- `notifications/cancelled` stops only the named call.
- `mcp --chrome <index.mjs>` adds the tools of Vixi for Chrome and hands `chrome_*` calls on to it.
- `resources/*` serves the [live preview](ARCHITECTURE.md#9-live-preview) as an MCP App, and works
  without the daemon.
- Up to 6 `elicitation/create` approval questions per call. Without form elicitation, use a
  one-use `http://127.0.0.1:<port>/?t=<token>` link.
- Plain `ok` responses contain screen text and pictures. Extra fields or other statuses prepend
  JSON. `error` and `blocked` set `isError`.

## Daemon

`~/.vixi-computer/daemon.sock` on macOS/Linux, or `\\.\pipe\vixi-computer-<username>` on Windows
(hashed per `VIXI_COMPUTER_HOME` when set, or overridden via `VIXI_COMPUTER_SOCKET`). Send
concurrent `{ id, method, params? }` requests with numeric IDs. Malformed requests are ignored.
Disconnecting stops the connection's sessions and streams.

Replies are `{ id, ok: true, result }` or `{ id, ok: false, error: { code, message } }`.

### Versions

- `DAEMON_PROTOCOL` is `4`. Safety changes to the daemon or native app can bump it within a release.
- Require strict SemVer 2.0.0 without surrounding whitespace. `major`, `minor` and `patch` must be
  safe integers. Reject older `major.minor.patch` or, for equal triples, lower protocols regardless
  of prerelease/build suffixes. Missing protocol counts as 0.
- Replace incompatible daemons after requesting shutdown. Fail if the connection stays open beyond 10 s.

### Methods

| Method               | Params                            | Result                                                                                |
| -------------------- | --------------------------------- | ------------------------------------------------------------------------------------- |
| `version`            |                                   | `{ version, protocol }`                                                               |
| `health`             |                                   | `{ computer, version, platform, ok, missing, actions?, driverVersion?, limitation? }` |
| `tool.call`          | `{ name, args, caller, callId? }` | [Outcome](#tool-outcomes). `caller` is `{ threadId, autoApprove? }`                   |
| `tool.cancel`        | `{ threadId, callId }`            | `{ ok: true }`                                                                        |
| `consent.list`       |                                   | Pending approvals                                                                     |
| `consent.respond`    | `{ requestId, scope }`            | `{ ok }`, false if expired or answered                                                |
| `stop`               | `{ threadId? }`                   | `{ cancelled, released }`, all sessions if omitted                                    |
| `views.list`         | `{ threadId }`                    | The session's windows, as [views](#views)                                             |
| `views.look`         | `{ threadId, view, seen?, ms }`   | What one looks like, once that is no longer `seen`, at the latest after `ms`          |
| `views.show`         | `{ threadId, view }`              | Brings the real window to the front                                                   |
| `stream.subscribe`   | `{ windowId, maxFps? }`           | `{ streamId }`, 0.5–30 fps, default 8                                                 |
| `stream.ack`         | `{ streamId, seq }`               | `{ ok }`, false for unowned streams                                                   |
| `stream.unsubscribe` | `{ streamId }`                    | `{ ok }`, same ownership check                                                        |
| `audit.tail`         | `{ limit? }`                      | Latest `audit.jsonl` entries, default 50, maximum 500                                 |
| `grants.list`        |                                   | Permanently approved app IDs                                                          |
| `grants.revoke`      | `{ appIds }`                      | `{ revoked }`                                                                         |
| `shutdown`           |                                   | `{ ok: true }` then stop work and close connections                                   |

`scope` accepts `once`, `session`, `always` or `deny`. Protected approvals reduce `session` and
`always` to `once`.

### Events

| Event                                 | Recipient                               |
| ------------------------------------- | --------------------------------------- |
| `{ event: "consent", request }`       | All connections when approval is needed |
| `{ event: "frame", frame }`           | Subscriber                              |
| `{ event: "stream.ended", streamId }` | Subscriber on daemon-initiated end      |

### Views

For the live preview. macOS only so far: elsewhere the list is empty. Types are in
[session.ts](../src/preview/session.ts).

- A view is `{ id, kind: "window", title, at, state }`. `state` is `live`, `held` (Stop, Take over
  or a handoff) or `private` (blocked and protected apps). `at` is when a call last used it.
- A look is `{ state: "live", hash, sharp, picture? }` or `{ state }` with `held`, `private`,
  `gone` or `busy` (no telling at the moment). Without `picture` it still looks as in `seen`,
  which is `{ hash, sharp }`.
- A picture leaves the daemon only while Vixi has the window, and only after a check for private
  files under the title the window has in it. One made while the user took over is thrown away.

### Streams

`frame` is `{ streamId, seq, windowId, width, height, mime, data, cursor?, at }` with base64
`data` and timestamp `at` in milliseconds. Draw the cursor and glide separately using
`{ label, action?, x?, y?, toX?, toY?, winWidth?, winHeight?, dir?, live?, seq? }`.
Scale window points from the top left using `winWidth` and `winHeight`.

- Send only picture or cursor changes. Idle capture intervals grow to 2 s. Steps restore full speed.
- Two unacknowledged frames pause delivery. `stream.ack` caps `seq` at the last frame sent.
- Recheck the window and reload `blocked.json` before each capture. Unreadable policy, blocked
  apps and protected apps end the stream.
- Closure, process change, failed checks, private files, user control or daemon shutdown trigger
  `stream.ended`. No further frames follow. Resubscribe to resume. Unsubscribe and disconnect
  produce no event.

### Tool outcomes

| `status`           | Meaning                      | Fields                                                                                      |
| ------------------ | ---------------------------- | ------------------------------------------------------------------------------------------- |
| `ok`               | Success                      | `result` may include `screen_text`, `screenshots`, `note` or `foreground`                   |
| `setup_required`   | Missing driver or permission | `device`, `missing`, `actions`, `message?`                                                  |
| `consent_required` | Approval needed              | `requestId`, `device`, `appId`, `appName?`, `windowId?`, `operation?`, `reason`, `message?` |
| `not_found`        | No matching app or window    | `message`                                                                                   |
| `blocked`          | Forbidden or denied          | `message`                                                                                   |
| `handoff`          | User intervention needed     | `message`, `seen?`                                                                          |
| `error`            | Failure                      | `code`, `message`, `seen?`                                                                  |

`seen` contains post-failure `screen_text` and `screenshots` when available. Safety checks can
prevent further reads.

`computer_act` uses zero-based step indexes. Preflight refusals, stops and cancellations omit
batch fields.

| Field            | Applies to                          | Meaning                                                                                                   |
| ---------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `completedCount` | Non-`ok`                            | Fully completed steps                                                                                     |
| `failedIndex`    | Non-`ok`                            | Interrupted or failed step, possibly partial. Absent for final read failure alone                         |
| `noRetry`        | `consent_required`                  | Earlier steps ran. Never replay the batch after approval                                                  |
| `unverified`     | `handoff`, `error`, `ok`'s `result` | Sent steps with unconfirmed effects. On success, only if no window changed. Check `note` before repeating |

| Error code          | Meaning                                           |
| ------------------- | ------------------------------------------------- |
| `invalid`           | Invalid arguments                                 |
| `stale_observation` | Expired ref, pixel or approval. Reread            |
| `lease_busy`        | Window held by another agent                      |
| `user_active`       | Risk of interrupting typing or moving focus       |
| `user_stopped`      | The user pressed Stop on the window               |
| `user_took_over`    | The user pressed Take over on the window          |
| `mac_locked`        | The Mac is locked, or Vixi can't tell             |
| `desktop_locked`    | The Windows/Linux desktop is locked or unreadable |
| `no_visible_change` | Stroke left picture unchanged                     |
| `stopped`           | Cancelled call                                    |
| `driver_error`      | Step or window check failed. See `message`        |

## Overlay

`vixi-overlay` reads stdin, emits stdout events and exits at EOF. Overlay and native
coordinates use points from the window's top left.

| Command                                       | Effect                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------- |
| `{ op: "strings", strings }`                  | Localise bar and banner. `strings.rtl` mirrors both                     |
| `{ op: "set", windowId, state, app }`         | Show outline and bar in `active`, `idle`, `takeover` or `stopped` state |
| `{ op: "cursor", windowId, id?, cursor }`     | Show step. `id` requests a reply                                        |
| `{ op: "handoff", windowId, open, message? }` | Toggle "Your turn" banner                                               |
| `{ op: "interactive", on }`                   | Enable bar clicks. Disabled during foreground input                     |
| `{ op: "remove", windowId }`                  | Clear window overlay                                                    |

`cursor` is `{ action, label, at?, to?, ms?, up?, live? }`. Actions are `move`, `click`,
`dblclick`, `rightclick`, `type`, `scroll`, `hover` and `drag`. Omit `at` to park the labelled
cursor in the corner. `to` and `ms` set drag destination and duration, `up` sets scroll direction,
and `live` tracks the pen without gliding.

| Event                                   | Meaning                                                         |
| --------------------------------------- | --------------------------------------------------------------- |
| `{ event: "cursor", id, ms, visible }`  | Arrival delay and window visibility                             |
| `{ event: "button", windowId, action }` | `takeover`, `stop`, `handback`, `dismiss` or `handoff_continue` |
| `{ event: "window_closed", windowId }`  | Window gone                                                     |

## Native app

`Vixi Computer Use.app` accepts one request per same-user connection on
`~/.vixi-computer/app.sock`. `windowId` is the macOS window number.

Replies are `{ ok: true }`, known fields below or `{ code, error }`.
Codes include `invalid`, `not_found`, `not_trusted`, `unsupported`, `user_active`, `elsewhere`,
`stopped`, `hold_failed` and `failed`.

### Questions

| Request                                                             | Answer                                                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `{ look: { pid, windowId, overlay?, hash?, sharp?, ms } }`          | [`{ title, hash, sharp, corner, mime?, data? }`](#look), `{ gone: true }`, or `{}` if it can't look             |
| `{ user: true }`                                                    | `{ idleMs, pid?, windowId?, locked? }`                                                                          |
| `{ lock: true }`                                                    | `{ locked? }`. Retry unknown once, then assume locked                                                           |
| `{ screen: true }`                                                  | `{ apps? }` with `id` and `name` across visible layers, excluding transparent, tiny and status-bar icon windows |
| `{ focus: { pid, windowId } }`                                      | [Keyboard target](#focus)                                                                                       |
| `{ windowState: { pid, windowId, inspect?, skipTableCells? } }`     | [Live window check](#windowstate)                                                                               |
| `{ coverAt: { pid, windowId, at: [x, y], ignorePid?, anyAbove? } }` | [`{ clear }`](#coverat)                                                                                         |
| `{ cell: { pid, windowId, at: [x, y] } }`                           | `{ cell? }` spreadsheet address                                                                                 |

### Actions

| Request                                                                | Effect                                                                |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `{ makeKey: { pid, windowId, again? } }`                               | Assign background keyboard focus. `again` forces reassignment         |
| `{ bringForward: { pid, windowId? } }`                                 | Raise app window                                                      |
| `{ keepBack: { id, pid? } }`                                           | Reverse unsolicited activation until disconnect                       |
| `{ letForward: { holdsKeys } }`                                        | Permit activation until disconnect, optionally holding keys up to 5 s |
| `{ reopen: pid }`                                                      | Request a background window for a windowless app                      |
| `{ quit: pid }`                                                        | Request normal quit                                                   |
| `{ pid?, windowId, click: { at: [x, y], count, isRight, modifiers } }` | Click or move only (`count: 0`)                                       |
| `{ pid?, windowId, keys: [{ key, modifiers }, …], mouse? }`            | Press keys. `mouse` records last agent pointer position               |
| `{ pid?, windowId, strokes: [[x, y, x, y, …], …], ms? }`               | Draw, maximum 10 s per stroke, default 1,200 points/s                 |

Vixi always supplies `pid` (`expectedPid`) for clicks, keys and strokes. A reused window number with a
different owner returns `not_found` without input. These operations and `makeKey` run serially.
They return `user_active` if the user occupies or just clicked another window of the same app.
Each pen move emits
`{ at: [x, y] }`. Disconnect lifts the pen or stops after the current key.

`keepBack` replies `{ ok: true }`, then emits `{ chosen: { pid, windowId } }` on user selection
and `{ left: { pid } }` on departure.

`letForward` returns `{ ok: true }` once active or `{ ok: false, code: "hold_failed", error }`.
With `holdsKeys`, only confirmed success permits input. Refusal, disconnect or 1.5 s silence
becomes `user_active`.

### `look`

Waits until the window no longer looks as in `hash`, at the latest `ms`. The picture is one snapshot of
the window with its sheets and menus and, from process `overlay`, Vixi's border, cursor and bar.
Whatever else covers the window is not in it. Coming back within 33 ms of the last one, it waits.

It is JPEG at quality 90 (`sharp: false`). Once the window has looked the same for 0.6 s, one PNG
with every pixel follows (`sharp: true`), or JPEG at quality 98 if that is over 2.2 MB. `corner` is
the radius of the window's corners as a part of its width.

### `focus`

| Field        | Meaning                                                  |
| ------------ | -------------------------------------------------------- |
| `here`       | Keyboard in this window                                  |
| `nowhere`    | No focus in app                                          |
| `password`   | Secure field focused anywhere in app, omitted if unknown |
| `cell`       | Spreadsheet cell focused                                 |
| `fileDialog` | Open or Save dialog hosted by another process            |
| `frame`      | Control or text insertion point `[x, y, width, height]`  |

### `windowState`

`inspect` adds file-related controls to titles, documents and blankness (256 elements or 60 ms).
`skipTableCells` excludes table contents for LibreOffice.

| Field                | Meaning                                                                                                          |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `blank`              | Only title and window buttons exposed                                                                            |
| `complete`           | Sufficient inspection. False triggers full read                                                                  |
| `documentKnown`      | Unambiguous document status including sheet parent. Explicit absence counts. Refuse after one inconclusive retry |
| `cgTitle`, `axTitle` | Window server and app titles respectively                                                                        |
| `document`           | Window's `AXDocument`                                                                                            |
| `parentDocument`     | Sheet parent's `AXDocument`                                                                                      |
| `elements`           | `role` plus available `title`, `description`, `label`, `value` and `selected`. Long text areas truncated         |

### `coverAt`

`clear` requires an on-screen window owned by `pid`, readable window data and an uncovered point.
Default checks count same-app and higher-layer windows. After raising, `anyAbove` counts every
visible window above the point. `ignorePid` excludes one process, normally the overlay.
