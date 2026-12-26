# Protocol

The messages between Vixi's parts, as of v2.0.6. Every message is one JSON object on one line.

| Connection                               | Transport                                                     | Limits                                                                          |
| ---------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [MCP client → `vixi-computer mcp`](#mcp) | stdin and stdout                                              | 4 MiB per line in. A longer line is skipped                                     |
| [Client → daemon](#daemon)               | `daemon.sock`, or a named pipe on Windows                     | 4 MiB of unread requests, 32 MiB per answer or event                            |
| Daemon → cua-driver                      | MCP over the driver's stdin and stdout, a process per session | 32 MiB of unread output                                                         |
| [Daemon → overlay](#overlay)             | stdin and stdout                                              | 65,536 UTF-16 code units per event (about 64K chars)                            |
| [Daemon → native app](#native-app)       | `app.sock`                                                    | 4 MiB per request (including newline), 65,536 UTF-16 code units per answer line |

Going over the daemon, driver or overlay limits ends the connection or overlay process; oversized
lines on native hold sockets are discarded without closing the connection. The sockets are in
`~/.vixi-computer` (`0700`) with mode `0600`.

## MCP

JSON-RPC 2.0, MCP version `2025-11-25`. If the client asks for another version, the server answers
with that one.

- `initialize` and `tools/list` work without the daemon. The first `tools/call` starts it if needed.
- `mcp --device <hostname>` exits unless the computer has exactly that host name.
- Each connection is its own session. `VIXI_THREAD_ID` adds a label to the session's id. Connections
  with the same label still don't share approvals or leases.
- `notifications/cancelled` stops one call and leaves the others running.
- When a call needs approval, clients that support form elicitation get `elicitation/create`, at
  most six times per call. Others get a one-time link to a local page:
  `http://127.0.0.1:<port>/?t=<token>`.
- An `ok` answer is usually just the screen text and pictures. If there is more to say, the first
  part is a line of JSON, as it is for every other status. `error` and `blocked` also set `isError`.

## Daemon

The socket is `~/.vixi-computer/daemon.sock`. On Windows it is the named pipe
`\\.\pipe\vixi-computer-<username>`, with the user name URL-encoded.

A request is `{ id, method, params? }`, with a number as its `id`. The answer is
`{ id, ok: true, result }` or `{ id, ok: false, error: { code, message } }`. A client can have
several requests open. Lines that aren't valid requests are ignored. When a connection closes, the
daemon stops the sessions it called for and ends its streams.

### Versions

`version` returns `{ version, protocol }`. The protocol number is `DAEMON_PROTOCOL`, now `3`. It
goes up when the daemon or native app changes in a way that matters for safety within one package
version.

`vixi-computer mcp` parses the version as strict SemVer 2.0.0 (no surrounding whitespace, and
`major`, `minor` and `patch` must be safe integers) and uses the running daemon only if:

1. its version is valid and its `major.minor.patch` is not older than the client's, and
2. its protocol is at least the client's, if `major.minor.patch` is the same. A pre-release or build
   suffix doesn't get around this, and a missing protocol counts as 0.

Otherwise it asks the daemon to shut down and starts its own. If the old one hasn't closed the
connection within ten seconds, the client gives up with an error.

### Methods

| Method               | Params                            | Result                                                                                  |
| -------------------- | --------------------------------- | --------------------------------------------------------------------------------------- |
| `version`            |                                   | `{ version, protocol }`                                                                 |
| `health`             |                                   | `{ computer, version, platform, ok, missing, actions, driverVersion?, limitation? }`    |
| `tool.call`          | `{ name, args, caller, callId? }` | A [tool outcome](#tool-outcomes). `caller` is `{ threadId, autoApprove? }`              |
| `tool.cancel`        | `{ threadId, callId }`            | `{ ok: true }`. Stops that call                                                         |
| `consent.list`       |                                   | Approvals that wait for an answer                                                       |
| `consent.respond`    | `{ requestId, scope }`            | `{ ok }`, false if it no longer waits. `scope` is `once`, `session`, `always` or `deny` |
| `stop`               | `{ threadId? }`                   | `{ cancelled, released }`. Without a thread it stops everyone's work                    |
| `stream.subscribe`   | `{ windowId, maxFps? }`           | `{ streamId }`. `maxFps` is 8 by default, from 0.5 to 30                                |
| `stream.ack`         | `{ streamId, seq }`               | `{ ok }`, false for a stream this connection doesn't have                               |
| `stream.unsubscribe` | `{ streamId }`                    | `{ ok }`, as above                                                                      |
| `audit.tail`         | `{ limit? }`                      | The last entries of the current `audit.jsonl`: 50 by default, 500 at most               |
| `grants.list`        |                                   | Ids of apps that are always allowed                                                     |
| `grants.revoke`      | `{ appIds }`                      | `{ revoked }`                                                                           |
| `shutdown`           |                                   | `{ ok: true }`. The daemon then stops its work and closes all connections last          |

For actions that must ask every time, `session` and `always` count as `once`.

### Events

| Event                                 | Sent                                               |
| ------------------------------------- | -------------------------------------------------- |
| `{ event: "consent", request }`       | To every connection, when an approval is needed    |
| `{ event: "frame", frame }`           | To the subscriber                                  |
| `{ event: "stream.ended", streamId }` | To the subscriber, when the daemon ends the stream |

### Streams

A frame is `{ streamId, seq, windowId, width, height, mime, data, cursor?, at }`. `data` is the
picture in base64 and `at` is a time in milliseconds. `cursor` is
`{ label, action?, x?, y?, toX?, toY?, winWidth?, winHeight?, dir?, live?, seq? }`, in points from
the window's top-left corner. Use `winWidth` and `winHeight` to scale it to the picture.

- **Backpressure.** Acknowledge frames with `stream.ack`. With two frames unacknowledged, the daemon
  sends no more. An acknowledgement beyond the last frame sent counts as that frame.
- **Pacing.** A frame is sent only if the picture or the cursor changed. Without changes, the time
  between captures grows to two seconds.
- **Blocklist.** `blocked.json` is read again before every capture. If the app is now blocked, or
  the file can't be read, the stream ends.
- **End.** `stream.ended` comes when the window closes, belongs to another process, can't be
  checked, shows a recognised private file, or passes to the user, and when the daemon shuts down.
  No more frames follow, and a new subscription is needed. After `stream.unsubscribe` or a closed
  connection there is no event.

### Tool outcomes

Every outcome has a `status`:

| Status             | Meaning                                              | Fields besides the batch fields below                                                       |
| ------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `ok`               | It worked                                            | `result`, often with `screen_text`, `screenshots`, `note` or `foreground`                   |
| `setup_required`   | The driver or a permission is missing                | `device`, `missing`, `actions`, `message?`                                                  |
| `consent_required` | The user has to approve                              | `requestId`, `device`, `appId`, `appName?`, `windowId?`, `operation?`, `reason`, `message?` |
| `not_found`        | No running app or window matches                     | `message`                                                                                   |
| `blocked`          | The app or window is off limits, or the user said no | `message`                                                                                   |
| `handoff`          | The user has to do this, such as typing a password   | `message`, `seen?`                                                                          |
| `error`            | It failed                                            | `code`, `message`, `seen?`                                                                  |

`seen` has the windows as the steps left them, with `screen_text` and `screenshots`.

**Batch fields.** `computer_act` adds these when a batch ended early. Indexes start at 0.

| Field            | On                                   | Meaning                                                                                                              |
| ---------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `completedCount` | Every status except `ok`             | How many of the agent's steps finished completely                                                                    |
| `failedIndex`    | Every status except `ok`             | The step that failed or was interrupted. It may have run in part. Missing if only the window check afterwards failed |
| `noRetry`        | `consent_required`                   | `true` when earlier steps have run. Don't send the same batch again after approval                                   |
| `unverified`     | `handoff`, `error`, `result` of `ok` | Steps that were sent, but whose effect the driver couldn't confirm                                                   |

An `ok` result has `unverified` only if no window changed either. A `note` then says to check before
repeating the step. The batch fields are missing when a check stopped the call before anything ran,
and when the call was stopped or cancelled.

| Error code          | Meaning                                                                    |
| ------------------- | -------------------------------------------------------------------------- |
| `invalid`           | Wrong arguments                                                            |
| `stale_observation` | A ref, pixel or approval is out of date. Read the window again             |
| `lease_busy`        | Another agent is using the window                                          |
| `user_active`       | The step could interrupt the user's typing or move their keyboard          |
| `user_stopped`      | The user pressed Stop on the window                                        |
| `user_took_over`    | The user pressed Take over on the window                                   |
| `mac_locked`        | The Mac is locked, or Vixi can't tell                                      |
| `no_visible_change` | A stroke left the window as it was                                         |
| `stopped`           | The call was cancelled                                                     |
| `driver_error`      | The step failed, or the window couldn't be checked. The message says which |

## Overlay

`vixi-overlay` reads commands on stdin, writes events to stdout and exits when stdin ends.
Coordinates are points from the window's top-left corner.

| Command                                       | Effect                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------- |
| `{ op: "strings", strings }`                  | Sets the words on the bar and banner. `strings.rtl` mirrors them                        |
| `{ op: "set", windowId, state, app }`         | Shows the outline and bar: `active`, `idle`, `takeover` or `stopped`                    |
| `{ op: "cursor", windowId, id?, cursor }`     | Shows a step. With an `id`, the overlay answers                                         |
| `{ op: "handoff", windowId, open, message? }` | Opens or closes the "Your turn" banner                                                  |
| `{ op: "interactive", on }`                   | Turns clicks on the bar on or off. Off while a step is in front, so none can land on it |
| `{ op: "remove", windowId }`                  | Takes everything off the window                                                         |

`cursor` is `{ action, label, at?, to?, ms?, up?, live? }`. `action` is `move`, `click`, `dblclick`,
`rightclick`, `type`, `scroll`, `hover` or `drag`. Without `at`, the cursor rests in the corner with
its label. `to` and `ms` are the end and length of a drag, `up` is the direction of a scroll, and
`live` follows a moving pen without a glide.

| Event                                   | Meaning                                                                          |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| `{ event: "cursor", id, ms, visible }`  | The cursor arrives in `ms`. `visible` is false when nobody could see the window  |
| `{ event: "button", windowId, action }` | The user pressed `takeover`, `stop`, `handback`, `dismiss` or `handoff_continue` |
| `{ event: "window_closed", windowId }`  | The window is gone                                                               |

## Native app

`Vixi Computer Use.app` listens on `~/.vixi-computer/app.sock` and accepts only processes of the
same user. There is one request per connection. `windowId` is the macOS window number, and
coordinates are points from the window's top-left corner.

An answer is `{ ok: true }`, the fields in the tables, or `{ code, error }`. Fields that aren't
known are left out. The codes are `invalid`, `not_found`, `not_trusted`, `unsupported`,
`user_active`, `elsewhere`, `stopped`, `hold_failed` and `failed`.

### Questions

| Request                                                             | Answer                                                                                                                            |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `{ user: true }`                                                    | `{ idleMs, pid?, windowId?, locked? }`: how long the user has been idle, and the window they are in                               |
| `{ lock: true }`                                                    | `{ locked? }`. On an unknown answer, the daemon asks once more and treats still-unknown as locked                                 |
| `{ screen: true }`                                                  | `{ apps? }`: `id` and `name` of apps with a visible window on any layer (excluding transparent, tiny and status-bar icon windows) |
| `{ focus: { pid, windowId } }`                                      | What has the keyboard, see [`focus`](#focus)                                                                                      |
| `{ windowState: { pid, windowId, inspect?, skipTableCells? } }`     | A live check of the window, see [`windowState`](#windowstate)                                                                     |
| `{ coverAt: { pid, windowId, at: [x, y], ignorePid?, anyAbove? } }` | `{ clear }`: whether nothing covers the point, see [`coverAt`](#coverat)                                                          |
| `{ cell: { pid, windowId, at: [x, y] } }`                           | `{ cell? }`: the address of the spreadsheet cell at that point                                                                    |

### Actions

| Request                                                                | Effect                                                                                                                         |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `{ makeKey: { pid, windowId, again? } }`                               | Moves the app's keyboard to this window, behind the user's. `again` does so even if it is there already                        |
| `{ bringForward: { pid, windowId? } }`                                 | Puts one window of the app in front                                                                                            |
| `{ keepBack: { id, pid? } }`                                           | Sends the app back when it puts itself in front, until the connection closes                                                   |
| `{ letForward: { holdsKeys } }`                                        | Lets any app have the front until the connection closes. With `holdsKeys` it also holds the user's keys, for 5 seconds at most |
| `{ reopen: pid }`                                                      | Asks an app without a window to open one, behind the user's                                                                    |
| `{ quit: pid }`                                                        | Asks an app to quit                                                                                                            |
| `{ pid?, windowId, click: { at: [x, y], count, isRight, modifiers } }` | Clicks. A `count` of 0 only moves the mouse                                                                                    |
| `{ pid?, windowId, keys: [{ key, modifiers }, …], mouse? }`            | Presses keys. `mouse` is where the agent's mouse was last                                                                      |
| `{ pid?, windowId, strokes: [[x, y, x, y, …], …], ms? }`               | Draws. `ms` is the length of each stroke, up to 10 seconds. The default speed is 1,200 points a second                         |

**`pid` on clicks, keys and strokes** is the process that should own the window (`expectedPid` in
the code). macOS reuses window numbers, so if another process owns it now, the app answers
`not_found` and sends nothing. Vixi always sends it.

**These three and `makeKey` run one at a time.** They answer `user_active` if the user is in another
window of the same app, or has just clicked one. While the pen draws, there is a line
`{ at: [x, y] }` for each move. Closing the connection lifts the pen, or stops the keys after the
one that is down.

**`keepBack`** answers `{ ok: true }` and keeps the connection open. It then sends
`{ chosen: { pid, windowId } }` when the user switches to the app and `{ left: { pid } }` when they
leave it.

**`letForward`** answers `{ ok: true }` once the hold is active. If it can't hold the keys, it
answers `{ ok: false, code: "hold_failed", error }`. With `holdsKeys`, the daemon goes ahead only
after `ok: true`. A refusal, a closed connection or 1.5 seconds of silence becomes `user_active`.

### `focus`

| Field        | Meaning                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `here`       | The keyboard is in this window                                                                                       |
| `nowhere`    | Nothing in the app has the keyboard                                                                                  |
| `password`   | It is in a password field. Missing if the app doesn't say. `true` also if that field is in another window of the app |
| `cell`       | It is in a spreadsheet cell                                                                                          |
| `fileDialog` | It is in an Open or Save dialog, which another process shows for the app                                             |
| `frame`      | `[x, y, width, height]` of the control, or of the insertion point in a text area                                     |

### `windowState`

Without `inspect`, it returns the titles and documents, and whether the window is blank. With
`inspect`, it also looks through controls that could name a private file, up to 256 elements or 60
ms. `skipTableCells` leaves out what is in tables. Vixi uses it for LibreOffice.

| Field                | Meaning                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `blank`              | The app says nothing about the window except its title and buttons                                                             |
| `complete`           | The check saw all it needed. If false, the daemon does a full read                                                             |
| `documentKnown`      | macOS gave a clear answer about the document, and for a sheet about its parent window's too. "No document" counts as an answer |
| `cgTitle`, `axTitle` | The title according to the window server and to the app                                                                        |
| `document`           | The window's `AXDocument`                                                                                                      |
| `parentDocument`     | The `AXDocument` of the window that a sheet is attached to                                                                     |
| `elements`           | What `inspect` found: `role`, and if known `title`, `description`, `label`, `value` and `selected`. Long text areas are cut    |

If `documentKnown` isn't `true` after one more try, the daemon refuses the window.

### `coverAt`

`clear` is `true` only if the window is on the screen, belongs to `pid` and nothing relevant covers
the point.

- By default, another window of the same app or one on a higher layer covers it. Ordinary windows of
  other apps don't count, because bringing the window forward puts it above them.
- With `anyAbove`, any visible window above the point covers it. Vixi uses this after raising the
  window.
- `ignorePid` leaves out one process, which is Vixi's overlay.

If anything about the windows can't be read, `clear` is `false`.
