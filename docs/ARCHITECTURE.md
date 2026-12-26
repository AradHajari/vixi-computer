# How Vixi Computer Use works

An agent asks for steps in an app window. Vixi moves an AI cursor to each target and does the step
as the cursor arrives, in that window, while you work in another one. This page describes v2.0.6.

1. [The parts](#1-the-parts)
2. [One call, start to end](#2-one-call-start-to-end)
3. [Checks before every step](#3-checks-before-every-step)
4. [Focus and your keyboard](#4-focus-and-your-keyboard)
5. [When a batch stops halfway](#5-when-a-batch-stops-halfway)
6. [The cursor](#6-the-cursor)
7. [Drawing, keys and empty-tree apps](#7-drawing-keys-and-empty-tree-apps)
8. [Small reads](#8-small-reads)
9. [Live view](#9-live-view)
10. [macOS permissions](#10-macos-permissions)
11. [Where to look in the code](#11-where-to-look-in-the-code)

## 1. The parts

```
 MCP client A ──stdio──▶ cli.mjs mcp ─┐
 MCP client B ──stdio──▶ cli.mjs mcp ─┤ JSON lines over ~/.vixi-computer/daemon.sock
                                      ▼
                            cli.mjs serve (one per user)
                            permissions, window leases, steps
                              │                    │                      │
                              │ stdin/stdout       │ driver.sock          │ app.sock
                              ▼                    ▼                      ▼
                       vixi-overlay         ┌───── Vixi Computer Use.app ──────┐
                       outline, cursor,     │  cua-driver          Vixi's own  │
                       buttons              │  reads, clicks,      pen, keys,  │
                                            │  keys, pictures      focus       │
                                            └──────────────────────────────────┘
```

| Part                    | Job                                                                                                                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.mjs mcp`           | Started by your MCP client, once per session. Checks arguments, asks for approvals and passes calls on                                                                                                                       |
| `cli.mjs serve`         | The daemon all sessions share. Ends ten minutes after the last client leaves                                                                                                                                                 |
| `Vixi Computer Use.app` | The only part with macOS permissions. Runs [cua-driver](https://github.com/trycua/cua), which does most reads and input, next to Vixi's own [native code](../native/app) for drawing, empty-tree apps, focus and live checks |
| `vixi-overlay`          | Draws the outline, cursor and buttons. Has no permissions and sends no input                                                                                                                                                 |

On Linux and Windows the daemon talks to cua-driver directly. There is no overlay or pen, and Vixi
never takes the front window there. Linux is experimental and Windows is untested.

## 2. One call, start to end

```json
{
  "steps": [
    { "tool": "type", "window_id": 41, "ref": "B2", "text": "4.50\n5.20" },
    { "tool": "click", "ref": "e12" }
  ]
}
```

1. **Queue.** `computer_act` calls from one session run one after another. Session Stop or client
   cancellation ends a waiting call at once instead of waiting for its turn; the window Stop button
   aborts calls already holding that window. Different sessions can work at the same time.
2. **Arguments.** Unknown fields, unknown step tools and more than 50 steps are refused before
   anything runs.
3. **Window.** An app name means its main window: layer 0 first, then visible, titled and largest.
4. **Permission.** Blocked apps are refused and protected ones ask. The call then takes a lease on
   each window, so no other agent can write to it. A lease lasts 60 seconds after its last use.
5. **Targets.** A ref stays on one control while it can be matched unambiguously across reads.
   Pixels belong to the last screenshot and are refused once the window has another size.
6. **Steps.** For each one, Vixi checks the window ([section 3](#3-checks-before-every-step)), moves
   the cursor and sends the input. If a step opens a dialog, the next unbound step (one without its
   own `window_id`, known element ref, or screenshot coordinates) goes there, after the same checks.
   When the dialog closes, steps continue in the window underneath.
7. **Answer.** The agent gets what changed in each window, with recognised secrets removed and the
   text marked as untrusted.

## 3. Checks before every step

A window can change between two steps of a batch, so Vixi checks it again before each one, except
`wait`. The Mac must be unlocked, and the window must not show a recognised private file.

Reading a whole window each time would be slow. Vixi's native code first tries a shorter check
(`Focus.windowState`):

| Window                                                  | What Vixi checks                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Windows with an empty accessibility tree (e.g. Blender) | Proof that it is still blank: at most 16 direct children, and only window buttons, the title or empty groups among them               |
| Most apps                                               | A walk through the controls that could name a file, such as tabs, text areas and pop-up buttons. It stops after 256 elements or 60 ms |
| Mail and chat apps                                      | Title and document only                                                                                                               |
| Browsers, file managers, terminals                      | A full read                                                                                                                           |

If the short check hits a sheet, web content, an error or its limit, Vixi does a full read instead.
Anything private that it has already seen still blocks the window.

**The document has to be known.** The driver doesn't report a window's document reliably, so Vixi
asks macOS for `AXDocument` itself, in parallel with full reads. For a sheet it also asks for the
document of the window it is attached to. "This window has no document" is a valid answer. An error
is not: after one more try, Vixi refuses the window. The check is called `documentKnown` in the
code.

**Finding the window** takes several routes, because not every app lists its windows the same way.
`resolveAXWindow` tries them in this order:

1. its cache, after checking that the window number still matches
2. sheets attached to the app's windows
3. the app's window list
4. the focused window, the main window, and the window of the focused control
5. the app's direct children, where LibreOffice keeps some documents
6. a private macOS call for windows on another Space, limited to 250 ms

A sheet whose parent window can't be found is refused.

**Password fields.** Right before anything that types or could paste, Vixi asks macOS what has the
keyboard ([`passwords.ts`](../src/passwords.ts)). See [SECURITY.md](../SECURITY.md#password-fields)
for what that catches.

## 4. Focus and your keyboard

Most reading, clicking, typing and drawing works in the background. Vixi uses accessibility actions
or sends events to one process, and your pointer stays where it is. macOS wasn't built for two
people at one desktop, though, and some of it only works in front. Vixi keeps those moments short
and refuses what it can't do safely. It can't rule out every lost key or focus change.

### One keyboard per app

An app has one key window, and text sent to the app goes there. If you are in one window of an app,
Vixi can't type in another window of it without moving your keyboard. So it refuses input to that
other window with `user_active` until you switch apps. `checkKeyboard` tests this before each step
and again right before input is sent, and the native app tests it before each key, click and stroke.
If Vixi can't tell which window you are in, it refuses too.

If you are in a different app, Vixi can move the keyboard between the agent's windows behind yours.

### Steps that need the front

Some apps ignore background input. When the driver reports that, or a field won't take the keyboard,
Vixi may bring the window forward:

1. It waits until you have been idle for 1.5 seconds. If that doesn't happen within 20 seconds, the
   step fails with `user_active`. Only one agent can have the front at a time.
2. It holds your keys in memory. If it can't, for example because a password field has your
   keyboard, the step fails with `user_active`.
3. It does the step and gives the front back to your window, unless you have moved on or pressed
   Take over.
4. It sends the held keys on once it has confirmed that your exact window has the keyboard.
   Otherwise it drops them.

The hold ends after five seconds, whatever happens. A slower step means that the held keys are
dropped and new ones go to whatever has focus.

Menu commands never take this route, because a slow menu can outlast the hold. They run in the
background or fail. `computer_app` with `focus` is the one action that leaves the window in front.

### Clicks in front

A click in front hits whatever is at that point of the screen, so Vixi first checks what covers it.

- **Direct route.** For clicks on a pixel, `SkyLight.coverAt` looks for another window of the same
  app, or one on a higher layer, above the point. If there is none, the driver activates the window
  and clicks in one operation (`delivery_mode: "foreground"`).
- **Raise first.** For all other steps, and if something covers the point or the driver reports that
  the window didn't get focus, Vixi raises the window (`Desk.raise`) and checks again. This time any
  window above the point counts, except Vixi's overlay. For a drag, both the start and the drop
  point must be clear. If they aren't, the step fails and nothing is clicked.

If the driver can't confirm that your window came back, the click may already have landed. Vixi
reports that and doesn't click again.

### Apps that jump to the front

Some apps bring themselves forward, often seconds after a click. From an agent's first step in an
app until a minute after its last, [`FrontGuard`](../native/app/FrontGuard.swift) sends such an app
back. It leaves the app alone if you chose it: with a click, the app switcher, another Space or
Spotlight.

This is a reaction, so there is a gap. A key pressed in it can be lost or reach the agent's app. An
app you open in some other way, such as with a third-party launcher, may be sent back until you
click its window or press Take over.

### Menus that take your keys

macOS can give your keyboard to a menu that an agent opened behind your window, such as one in a
Save dialog. Vixi checks for that every 10 ms. When it happens,
[`KeyDetour`](../native/app/KeyDetour.swift) forwards your keys to your app and lets the menu stay
open. If you press a macOS shortcut such as Command-Tab, Vixi closes the menu first, because macOS
ignores its shortcuts while a menu has the keyboard.

A key pressed before Vixi notices goes to the menu. Menus that you open yourself keep your keys.

## 5. When a batch stops halfway

A batch stops at the first step that fails. Steps that already ran are not undone, so the answer
says how far it got. Step numbers start at 0.

| Field            | Meaning                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `completedCount` | How many of the agent's steps finished completely                                                                           |
| `failedIndex`    | The step that failed. It may have run in part. Missing if all steps ran and only the check of the windows afterwards failed |
| `noRetry`        | An approval came up after earlier steps had run. Vixi does not replay the batch once you approve                            |
| `unverified`     | Steps that were sent, but whose effect the driver couldn't confirm                                                          |

After an ordinary failure the answer also shows the windows as they are now. If a safety check
interrupted the batch, Vixi reads nothing more. If you stop the call, the answer says so and has no
step count.

When every step ran, `unverified` appears only if the windows didn't change either. It comes with a
note to check before repeating the step.

## 6. The cursor

The cursor glides to the target in 260 to 450 ms, and the step happens when it arrives. The overlay
reports how long the glide takes and the daemon waits that long, with a limit of 800 ms.

- If nobody can see the window, there is no wait. That is the case when it is minimized, fully
  covered or on another Space, unless someone has it open in the [live view](#9-live-view).
- With Reduce Motion on, the cursor jumps to its target.
- When a step doesn't say where to type, the cursor goes to the control that has the keyboard, if
  the app reports it.
- Work goes on if the overlay crashes or doesn't answer within 1.5 seconds.

The overlay sits directly above the agent's window. Put your own window on top, and it covers the
cursor and the outline too. Pressing a button on the overlay doesn't take the keyboard from your
app.

## 7. Drawing, keys and empty-tree apps

**Drawing.** cua-driver drags in straight lines. A `draw` step sends the whole path to Vixi's
[pen](../native/app/Pen.swift): one press, many moves, one release. With `smooth` on, it draws a
curve through the points. The pen waits for the app after each move, so slow apps don't cut corners.
If the window looks the same afterwards, the step fails with `no_visible_change`.

**Keys.** Keys that name no field are sent by Vixi itself. The driver needs about a third of a
second for each one, and it turns shortcuts into menu commands, which can act on the wrong thing.
For Open and Save dialogs, the keys go to the macOS process that shows them.

**Windows with an empty accessibility tree.** Blender and many games tell macOS nothing about what
is in their windows. The agent works from pictures there, and Vixi sends clicks and keys the way
hardware would: a mouse move before each press, and Shift as a key of its own.

**LibreOffice** takes pixel clicks on a sheet only in front. When it reports which cell is at the
point, Vixi goes to that cell by its address in the background. If a chart is being edited, Vixi
first moves the keyboard back to the sheet.

## 8. Small reads

Most of the cost of computer use is the model reading the screen again.

- **Short outlines.** Vixi leaves out empty cells, scroll bars and layout, and writes a table row on
  one line ([`outline.ts`](../src/outline.ts)).
- **Refs that last.** A button stays `e12` while it can be matched unambiguously, so an agent can
  plan several calls from one read (refs can change if matching becomes ambiguous).
- **Changes only.** After steps, the agent gets what is new (`+`), different (`~`) or gone (`-`),
  falling back to the full outline once the diff reaches 60% of the outline's size.
- **Pictures when they help.** They come on request, or when a window has nothing to read.
- **Batches.** One call can have 50 steps in several windows.

Some apps replace their own process while they start, and macOS then keeps a dead connection to the
old one. Vixi recognises that and restarts the driver. Refs survive it.

## 9. Live view

A client of the daemon's socket can watch one window ([`stream.ts`](../src/stream.ts)). Vixi
captures it only while someone watches.

- Frames go out when the picture or the cursor has changed, at up to 8 per second by default. When
  nothing happens, the captures slow down to one every two seconds. A step speeds them up again.
- With two unconfirmed frames, the viewer gets no more until it catches up.
- The cursor is sent next to the picture as a target point and an action. The viewer draws it and
  its glide. A watched window counts as visible, so steps wait for the cursor.
- Before every frame, Vixi reloads `blocked.json` and checks the window again.

Blocked and protected apps are never streamed. The stream ends if the window closes, changes
process, can't be checked, shows a recognised private file, or passes to you through Stop, Take over
or a handoff. After that, the viewer has to subscribe again. The pictures themselves are not
redacted.

## 10. macOS permissions

macOS ties permissions to an app's path and signature. Vixi keeps the app at one path and rebuilds
it only when the driver, the launcher, its icon or its settings change. Without your own signing
identity (`VIXI_SIGN_IDENTITY`), a rebuilt app has to ask for its permissions again.

`setup` raises all the prompts one after another, so they don't interrupt you later. macOS may still
ask once more about screen capture while another app records the screen.

## 11. Where to look in the code

| For                                    | Read                                                                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tools and argument checks              | [`src/tools.ts`](../src/tools.ts)                                                                                                                                                    |
| A call from start to end               | [`src/engine.ts`](../src/engine.ts), [`src/steps.ts`](../src/steps.ts)                                                                                                               |
| Reads and outlines                     | [`src/reader.ts`](../src/reader.ts), [`src/outline.ts`](../src/outline.ts)                                                                                                           |
| Live window checks                     | [`src/reader.ts`](../src/reader.ts), [`native/app/Focus.swift`](../native/app/Focus.swift)                                                                                           |
| Blocked apps and private files         | [`src/policy.ts`](../src/policy.ts), [`src/private.ts`](../src/private.ts)                                                                                                           |
| Approvals and the audit log            | [`src/consent.ts`](../src/consent.ts), [`src/consentPage.ts`](../src/consentPage.ts)                                                                                                 |
| Leases and taking the front            | [`src/leases.ts`](../src/leases.ts), [`src/desk.ts`](../src/desk.ts)                                                                                                                 |
| Stop, Take over and handoffs           | [`src/control.ts`](../src/control.ts), [`src/handoff.ts`](../src/handoff.ts)                                                                                                         |
| Focus and your keyboard                | [`FrontGuard`](../native/app/FrontGuard.swift), [`KeyHold`](../native/app/KeyHold.swift), [`KeyDetour`](../native/app/KeyDetour.swift), [`KeyWindow`](../native/app/KeyWindow.swift) |
| Covered points and private macOS calls | [`native/app/Target.swift`](../native/app/Target.swift)                                                                                                                              |
| The cursor                             | [`src/pointer.ts`](../src/pointer.ts), [`native/overlay`](../native/overlay)                                                                                                         |
| The pen                                | [`src/pen.ts`](../src/pen.ts), [`native/app/Pen.swift`](../native/app/Pen.swift)                                                                                                     |
| The driver and the macOS app           | [`src/driver`](../src/driver)                                                                                                                                                        |
| Messages between the parts             | [PROTOCOL.md](PROTOCOL.md)                                                                                                                                                           |
