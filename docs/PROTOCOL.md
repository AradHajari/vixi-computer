# Protocol

The messages between Vixi's parts. All of them are one JSON object per line.

## MCP (`vixi-computer mcp`)

JSON-RPC 2.0 on stdin and stdout, MCP `2025-11-25` and older versions.

- `initialize` and `tools/list` answer without starting the daemon. The server title identifies the host.
  `mcp --device <hostname>` requires the exact local hostname before startup. Plain `mcp` works on any host.
- Each stdio connection has its own session. A shared `VIXI_THREAD_ID` labels sessions without sharing approvals or leases.
- `tools/call` checks the arguments, connects to the daemon (starting it if needed) and forwards the call.
- `notifications/cancelled` stops that call, and leaves the session's other calls alone.
- `elicitation/create` goes to clients that support it when a call needs your approval. For the others the result contains a
  one-time link to a local page (`http://127.0.0.1:<port>/?t=<token>`) that asks the same question.

## Daemon (`vixi-computer serve`)

`~/.vixi-computer/daemon.sock`, mode `0600` in a `0700` directory (`\\.\pipe\vixi-computer` on Windows). A line may be up to
4 MiB. A client may have several requests open.

Requests are `{ id, method, params? }`. Answers are `{ id, ok: true, result }` or `{ id, ok: false, error }`.

| Method               | Params                            | Result                                                                              |
| -------------------- | --------------------------------- | ----------------------------------------------------------------------------------- |
| `version`            |                                   | `{ version }`                                                                       |
| `health`             |                                   | `{ computer, version, platform, driverVersion, ok, missing, actions, limitation? }` |
| `tool.call`          | `{ name, args, caller, callId? }` | a tool outcome, see below                                                           |
| `tool.cancel`        | `{ threadId, callId }`            | `{ ok }`; stops that one call                                                       |
| `consent.list`       |                                   | approvals that wait for an answer                                                   |
| `consent.respond`    | `{ requestId, scope }`            | `{ ok }`; scope is `once`, `session`, `always` or `deny`                            |
| `stop`               | `{ threadId? }`                   | `{ cancelled, released }`; without a thread it stops everyone's work                |
| `stream.subscribe`   | `{ windowId, maxFps? }`           | `{ streamId }`                                                                      |
| `stream.ack`         | `{ streamId, seq }`               | `{ ok }`; frames stop until earlier ones are acknowledged                           |
| `stream.unsubscribe` | `{ streamId }`                    | `{ ok }`                                                                            |
| `audit.tail`         | `{ limit? }`                      | the last entries of `audit.jsonl`                                                   |
| `grants.list`        |                                   | apps with a standing approval                                                       |
| `grants.revoke`      | `{ appIds }`                      | `{ revoked }`                                                                       |
| `shutdown`           |                                   | `{ ok }`                                                                            |

The daemon also sends `{ event: "consent", request }`, `{ event: "frame", frame }` and `{ event: "stream.ended", streamId }`.
When a connection closes, the work of the threads it called for stops.

### Tool outcomes

Every outcome has a `status`:

| Status             | Meaning                                                           |
| ------------------ | ----------------------------------------------------------------- |
| `ok`               | `result` holds the answer: often `screen_text` and `screenshots`  |
| `setup_required`   | the driver or a permission is `missing`; `actions` say what to do |
| `consent_required` | you have to approve; `requestId` identifies the question          |
| `not_found`        | no running app or window matches                                  |
| `blocked`          | the app is never available, or you declined it                    |
| `handoff`          | a person has to do this, such as typing a password                |
| `error`            | `code` is one of those below; `message` says what to do           |

`handoff` and `error` may have `seen`, with the windows as the steps left them. Over MCP an `ok` answer is only the text and
the pictures; anything else starts with a line of JSON that has the status.

| Error code          | Meaning                                                         |
| ------------------- | --------------------------------------------------------------- |
| `invalid`           | wrong arguments                                                 |
| `stale_observation` | a ref or pixel is from before the window changed: read it again |
| `lease_busy`        | another agent is using the window                               |
| `user_active`       | the step could interrupt typing or move your keyboard focus     |
| `user_stopped`      | you pressed Stop on the window                                  |
| `user_took_over`    | you pressed Take over on the window                             |
| `mac_locked`        | the lock screen is on, where macOS lets no app be used          |
| `no_visible_change` | a stroke left the window as it was                              |
| `stopped`           | the call was cancelled                                          |
| `driver_error`      | the step failed; the message names it                           |

## Overlay

`vixi-overlay` reads commands on stdin and writes events to stdout. It exits when stdin ends. Coordinates are points from the
window's top-left corner.

| Command                                      | Effect                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `{ op: "strings", strings }`                 | the words on the bar and banner; `strings.rtl` mirrors them                                 |
| `{ op: "set", windowId, state, app }`        | outline and bar: `active`, `idle`, `takeover` or `stopped`                                  |
| `{ op: "cursor", windowId, id?, cursor }`    | shows a step; with an `id` the overlay answers                                              |
| `{ op: "handoff", windowId, open, message }` | the "Your turn" banner                                                                      |
| `{ op: "interactive", on }`                  | whether the bar takes clicks; off while a step needs the front, so that none can land on it |
| `{ op: "remove", windowId }`                 | takes everything off the window                                                             |

`cursor` is `{ action, label, at?, to?, ms?, up?, live? }`. `action` is `move`, `click`, `dblclick`, `rightclick`, `type`,
`scroll`, `hover` or `drag`. Without `at` the cursor rests in the corner and shows the label. `to` and `ms` are the end and
the length of a drag. `live` follows a moving pen without a glide.

| Event                                   | Meaning                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `{ event: "cursor", id, ms, visible }`  | the cursor arrives in `ms`; `visible` is false when nobody could see the window |
| `{ event: "button", windowId, action }` | `takeover`, `stop`, `handback`, `dismiss` or `handoff_continue`                 |
| `{ event: "window_closed", windowId }`  | the window is gone                                                              |

## The native app

`~/.vixi-computer/app.sock`, mode `0600`, served by `Vixi Computer Use.app` to processes of the same user. One request per
connection. `windowId` is the window server's number of a window, and coordinates are points from its top-left corner.

| Request                                                          | Effect                                                                                                                                                               |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ user: true }`                                                 | `{ idleMs, pid?, windowId?, locked? }`: how long ago you last did something, the window you are in (or just clicked in a guarded app), and whether the Mac is locked |
| `{ lock: true }`                                                 | `{ locked? }`: lightweight lock-screen check (`null`/omitted fails closed when session state is unavailable)                                                         |
| `{ screen: true }`                                               | `{ apps }`: `id` and `name` of the apps with something on the screen, on every layer                                                                                 |
| `{ focus: { pid, windowId } }`                                   | `{ here, password?, … }`: what has the keyboard in a window, see below                                                                                               |
| `{ windowState: { pid, windowId, inspect?, skipTableCells? } }`  | `{ blank, complete, cgTitle?, axTitle?, document?, elements? }`: live check of a window's title, document, blankness and optional bounded privacy controls           |
| `{ coverAt: { pid, windowId, at: [x, y], ignorePid? } }`         | `{ clear }`: whether a window-local point is free of higher-layer or same-app covering windows (ignoring only Vixi's overlay)                                        |
| `{ cell: { pid, windowId, at: [x, y] } }`                        | `{ cell? }`: the address of the spreadsheet cell at a point, if the app says so                                                                                      |
| `{ makeKey: { pid, windowId, again } }`                          | gives the app's keyboard to one of its windows, behind yours (`user_active` if you are in or clicked another window of it); `again` even if it is there              |
| `{ keepBack: { id, pid? } }`                                     | sends an app back that puts itself in front, until the connection closes; emits `{ chosen: { pid, windowId } }` and `{ left: { pid } }`                              |
| `{ letForward: { holdsKeys } }`                                  | lets any app have the front, and may hold back what you type, until the connection closes                                                                            |
| `{ reopen: pid }`                                                | makes an app without a window open one, behind yours, as a click on its icon in the Dock does                                                                        |
| `{ quit: pid }`                                                  | asks an app to quit                                                                                                                                                  |
| `{ bringForward: { pid, windowId? } }`                           | puts an app in front, with one window                                                                                                                                |
| `{ windowId, click: { at: [x, y], count, isRight, modifiers } }` | clicks in a window whose app doesn't say what is in it; a `count` of 0 only moves the mouse                                                                          |
| `{ windowId, keys: [{ key, modifiers }, …], mouse }`             | presses keys there; `mouse` is where the last click or move was                                                                                                      |
| `{ windowId, strokes: [[x, y, x, y, …], …], ms? }`               | draws; `ms` is the time from press to release of each stroke, by default 1 s for 1,200 points                                                                        |

An answer is one line: what is in the table, `{ ok: true }`, or `{ code, error }`. While the pen draws there is a line
`{ at: [x, y] }` for every move before it. Closing the connection lifts the pen where it is, and ends the typing after the
key that is down.

`here` is whether the keyboard is in that window, and `nowhere` whether nothing in the app has it. `cell` is whether it is in a
spreadsheet cell. `password` is whether it is in a password field, and `frame` that field's
`[x, y, width, height]`, or those of the insertion point in a text area. `fileDialog` is whether it is in an Open or Save
dialog, which another process shows for the app. All are missing when the app doesn't say. When the keyboard is in another
window of the app, there is only `password: true`, if it is in a password field there.
