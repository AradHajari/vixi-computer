# How Vixi Computer Use works

An agent asks for steps in an app window. Vixi shows an AI cursor going to each step's target, and as the cursor arrives
the step happens, in that window only, while you keep working in another one. This page follows one call through the parts
that make that true, and explains the decisions that are hard to see in the code.

## 1. The parts

```
 MCP client A ──stdio──▶ cli.mjs mcp ─┐
 MCP client B ──stdio──▶ cli.mjs mcp ─┤ one line of JSON per message, over ~/.vixi-computer/daemon.sock (0600)
                                      ▼
                            cli.mjs serve (one per user)
                            who may do what, who holds which window, what to show
                              │                    │                      │
                              │ stdin/stdout       │ driver.sock          │ pen.sock
                              ▼                    ▼                      ▼
                       vixi-overlay         ┌───── Vixi Computer Use.app ─────┐
                       outline, cursor,     │  cua-driver          pen        │
                       bar; no permissions  │  reads, clicks,      strokes    │
                                            │  keys, captures                 │
                                            └─────────────────────────────────┘
```

- **`cli.mjs mcp`** is what your MCP client starts, once per session. It checks arguments, asks you for approvals, and passes
  calls on. It starts the daemon if there is none, with a short list of environment variables, so the daemon never sees the
  agent's API keys.
- **`cli.mjs serve`** is the daemon that all sessions share. It outlives them, so that two agents can work at once and your
  permissions stay granted. Ten minutes after the last client leaves, it ends, and everything below it with it.
- **`Vixi Computer Use.app`** is the only part macOS gives Accessibility and Screen Recording to. `vixi-computer setup` makes
  it on your Mac from the pinned [cua-driver](https://github.com/trycua/cua) release and Vixi's launcher
  ([`native/app`](../native/app)), which also holds the pen and tells the daemon what has the keyboard in a window.
- **`vixi-overlay`** ([`native/overlay`](../native/overlay)) draws. It has no permissions and sends no input.

On Linux and Windows the daemon talks to cua-driver directly, and there is no overlay and no pen yet.

## 2. One call, start to end

`computer_act { app: "LibreOffice", steps: [click "Bold", type "Total"], look_after: true }`

1. **Arguments** ([`tools.ts`](../src/tools.ts)). Unknown fields, unknown step tools, more than 25 steps: refused before
   anything runs.
2. **Window** ([`windows.ts`](../src/windows.ts)). The app's main window is the one an agent means when it names only the app:
   shown, titled, largest. Helper windows that an app never shows are left out.
3. **Permission** ([`policy.ts`](../src/policy.ts), [`consent.ts`](../src/consent.ts), [`leases.ts`](../src/leases.ts)).
   Password managers and system prompts are never touched. Protected apps ask you every time. Then the call takes the window's
   lease, so no other agent writes to the same window.
4. **What the steps refer to** ([`windowMemory.ts`](../src/windowMemory.ts)). A handle or a pixel is good only for the last
   read of this window. An older one is refused instead of clicking whatever is there now.
5. **Cursor, then step, one after the other** ([`engine.ts`](../src/engine.ts), [`pointer.ts`](../src/pointer.ts)). For each
   step the overlay is told the target and answers how long its glide takes. When the cursor arrives, Vixi makes sure that no
   text goes to a password field ([`passwords.ts`](../src/passwords.ts)), and sends the step. See section 3.
6. **What came of it.** Windows that the steps opened are reported by id and title, and `look_after` reads the dialog rather
   than the window it covers. Text from the screen is redacted, marked as untrusted, and returned with a compact screenshot.

Stop, Take over, or the client cancelling ends the call wherever it is, and lifts the pen if it is down.

## 3. The cursor and the action are one motion

The rules are those of Vixi for Chrome, so both look and behave the same:

- The cursor rests in the window's bottom-right corner and shows what the agent is doing ("Reading", "Looking at the
  window"). For a step it glides to the target in 260-450 ms with a label such as "Clicking Save", ripples as the click
  lands, follows a drag or the pen, and goes back to rest.
- The daemon does not guess when it arrives. The overlay answers each command with the duration of the glide and whether the
  window is on screen, and the step waits for exactly that long.
- An agent often types without saying where. macOS knows which control has the keyboard, so the cursor goes there: from cell to
  cell while one step fills a table.
- If nobody could see it, because the window is minimized, on another Space, or fully covered, there is nothing to wait for,
  and the steps follow each other at once.
- The cursor is decoration. If the overlay is slow, missing or crashes, calls go on without it.

The overlay's panels sit directly above their window in the window order, not above everything. If you put your editor over
the agent's window, your editor covers the outline and the cursor too. The panels can't become key, so pressing Stop does not
take the keyboard from the app you type in. They follow a moving window at display rate and check ten times a second otherwise.
What moves in the cursor, its halo and the dots while it types, stops when it rests or fades.

## 4. Your keyboard, pointer and front window stay yours

- **Reading, clicking, typing and drawing happen in the background.** The driver uses accessibility actions where an app has
  them and otherwise posts events to one process and one window. The system pointer does not move.
- **System prompts only appear during `setup`.** The one thing that used to take the keyboard at first use was macOS asking for
  a permission. `setup` raises each of those prompts, one after another, while you expect them.
- **One key window per app.** macOS has one keyboard target per app, so input to window B of an app would pull your typing
  out of window A of the same app. When you are typing in the app the agent works in, Vixi waits for a pause of 1.5 seconds.
- **Some steps need the front.** A few apps ignore background input. Only when the driver says so does Vixi bring the window
  forward: one agent at a time, after 1.5 seconds without input from you, and with your window restored afterwards. If you
  don't pause within ten seconds the agent gets `user_active` and nothing has happened.

## 5. The pen

cua-driver drags in straight lines, so a curve would be many short strokes with visible joints. `computer_draw` sends the
whole path to the app's pen instead: one press, a move for every point at up to 120 a second, one release. Points in between
come from a Catmull-Rom spline when `smooth` is on. The pen reports its position as it moves, and the cursor follows it.

After a stroke Vixi compares the window with a picture from before. If nothing changed, the call fails with
`no_visible_change` instead of letting the agent believe it drew something.

## 6. Small reads

Most of what computer use costs is the model reading the screen again and again.

- One tool list of 8 tools rather than the driver's 60 and more.
- A read is an outline of the window's controls with a 1280-pixel JPEG. `query` narrows it to matching controls, `since:
"latest"` returns what changed, `screenshot: false` leaves the picture out.
- `computer_act` takes up to 25 steps, and `look_after` returns the result in the same call.

## 7. macOS permissions stay granted

macOS remembers an answer by the app's path and its signature. The app therefore stays at one path, and is only rebuilt when
the driver or the launcher changed; the overlay is a separate program so that a change to it doesn't count. Without
`VIXI_SIGN_IDENTITY` the signature is ad-hoc, so an update that does change the app asks for both permissions again.

macOS keeps a second list of apps that may capture without its window picker. `setup` answers that one too. While another app
records the screen macOS may consult a different entry and ask once more.

## 8. Watching from somewhere else

[`stream.ts`](../src/stream.ts) sends a window's picture to a client of the socket, with the cursor's position beside it, so a
remote view can draw the cursor itself. It captures only while somebody watches, skips frames that didn't change, slows down
to one every two seconds when nothing happens, and waits when the viewer falls behind. Blocked and protected apps are never
streamed.

## 9. Where to look

| For                                           | Read                                                                                                              |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Tools, their descriptions and argument checks | [`src/tools.ts`](../src/tools.ts)                                                                                 |
| A call from start to end                      | [`src/engine.ts`](../src/engine.ts)                                                                               |
| Which apps are blocked or protected           | [`src/policy.ts`](../src/policy.ts)                                                                               |
| Approvals and the audit log                   | [`src/consent.ts`](../src/consent.ts), [`src/consentPage.ts`](../src/consentPage.ts)                              |
| Who has a window: agent, or you               | [`src/control.ts`](../src/control.ts), [`src/leases.ts`](../src/leases.ts)                                        |
| The cursor's timing and words                 | [`src/pointer.ts`](../src/pointer.ts), [`src/labels.ts`](../src/labels.ts), [`src/words.json`](../src/words.json) |
| What is drawn                                 | [`native/overlay`](../native/overlay)                                                                             |
| The pen                                       | [`src/pen.ts`](../src/pen.ts), [`native/app/Pen.swift`](../native/app/Pen.swift)                                  |
| Downloading the driver and making the app     | [`src/driver/fetch.ts`](../src/driver/fetch.ts), [`src/driver/macApp.ts`](../src/driver/macApp.ts)                |
| Every message between the parts               | [PROTOCOL.md](PROTOCOL.md)                                                                                        |
