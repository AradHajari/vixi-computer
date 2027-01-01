# How Vixi Computer Use works

## 1. The parts

```
 MCP client A ──stdio──▶ cli.mjs mcp ─┐
 MCP client B ──stdio──▶ cli.mjs mcp ─┤ JSON lines over daemon.sock / \\.\pipe\vixi-computer-*
                                      ▼
                            cli.mjs serve (one per user)
                            permissions, window leases, steps, app bridges
                              │                    │                      │
                              │ stdin/stdout       │ MCP stdio / socket   │ native helper IPC
                              ▼                    ▼                      ▼
                       Overlay                 cua-driver           Platform helper
                       macOS: Swift            reads, UIA/AX/X11    macOS: Vixi Computer Use.app
                       Windows: Direct2D       clicks, pictures     Windows: vixi-helper.exe (Rust)
                       Linux: GTK3/Cairo                            Linux: vixi_linux_helper.py
```

Each MCP session starts a CLI process for argument checks and approvals. All sessions share one
daemon per user (isolated per `VIXI_COMPUTER_HOME` / `VIXI_COMPUTER_SOCKET`). It exits ten minutes
after the last client disconnects.

- **macOS:** Only **Vixi Computer Use.app** holds macOS permissions, running
  [cua-driver](https://github.com/trycua/cua) alongside [native Swift code](../native/app) for
  focus, live checks, keys and drawing, plus the [Swift overlay](../native/overlay).
- **Windows:** [vixi-helper.exe](../native/platform/windows-helper) and
  [vixi-overlay.exe](../native/platform/windows-overlay) are Rust GUI-subsystem binaries
  (`#![windows_subsystem = "windows"]`, Per-Monitor DPI V2) communicating over private inherited
  stdio NDJSON. `vixi-helper.exe` provides lock detection, `GetGUIThreadInfo` + UIA focus/privacy
  probes, Z-order `coverAt`, `FrontGuard`/`KeyHold`, and child-HWND `PostMessageW` background
  strokes. Foreground escalation is disabled by default (`canForeground: false`) so Vixi never
  steals your cursor or keyboard.
- **Linux:** [vixi_linux_helper.py](../native/linux/vixi_linux_helper.py) and
  [vixi_linux_overlay.py](../native/linux/vixi_linux_overlay.py) communicate over private stdio
  NDJSON for persistent AT-SPI2 focus/privacy probes, fail-closed `loginctl` lock checks, idle
  telemetry, X11 stacking checks, and the GTK3/Cairo overlay.
- **App bridges (Windows & Linux):** Narrowly-scoped local bridges for
  [Krita](../native/bridges/krita) (`pykrita` `Node.paintPath` with per-process 256-bit token auth
  and document binding) and [LibreOffice Calc](../native/bridges/calc) (UNO over a private pipe
  with document binding and canonicalized `.ods`-only save folder) let agents paint and edit
  spreadsheets live on screen without moving the hardware pointer or stealing keyboard focus.

The overlays draw outlines, animated cursors, capsules and handoff banners, and never send input.

## 2. One call, start to end

```json
{
  "steps": [
    { "tool": "type", "window_id": 41, "ref": "B2", "text": "4.50\n5.20" },
    { "tool": "click", "ref": "e12" }
  ]
}
```

1. [Validate](../src/tools.ts) the entire `computer_act` call before execution. Unknown fields,
   unknown steps and batches over 50 steps fail.
2. [Queue](../src/engine.ts) calls serially per session. Other sessions run concurrently. Client
   cancellation and session Stop interrupt queued calls immediately. Window Stop interrupts calls
   holding that window.
3. Resolve the window. For an app name, prefer layer 0, then visible, titled and largest.
   Check [policy](../src/policy.ts) and approvals, then take an exclusive write
   [lease](../src/leases.ts) lasting 60 seconds from last use.
4. [Run each step](../src/steps.ts) after checking the window and moving the cursor. Refs follow
   controls across reads while matches remain unique. Screenshot coordinates expire on resize.
5. Follow a new dialog after checking it, unless the next step specifies a `window_id`, known ref
   or screenshot coordinates. Resume in the underlying window when the dialog closes.
6. Return changes per window, stripping recognised secrets and marking text untrusted.

## 3. Checks before every step

Except for `wait`, the Mac must be unlocked and the window clear of [private files](../src/private.ts).
Before repeating an expensive [full read](../src/reader.ts), Vixi tries
[`Focus.windowState`](../native/app/Focus.swift).

| App or window                          | Check                                                                                           |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Empty accessibility tree, e.g. Blender | At most 16 direct children, all title, window buttons or empty groups                           |
| Most apps                              | Inspect file-bearing controls such as tabs, text areas and pop-ups, up to 256 elements or 60 ms |
| Mail and chat                          | Title and document only                                                                         |
| Browsers, file managers, terminals     | Full read                                                                                       |

A sheet, web content, error or exhausted limit triggers a full read. Evidence of a private file
still blocks access even if the short check couldn't finish.

**Which document?** The driver can omit it. Vixi queries `AXDocument` directly, in parallel with
full reads, including the parent window for a sheet. An explicit "no document" counts.
If `documentKnown` still isn't true after one retry, or a sheet's parent can't be found, Vixi
refuses the window.

**Which window?** `resolveAXWindow` tries six routes in order.

1. Cached window, rechecking its number.
2. Sheets attached to the app's windows.
3. The app's window list.
4. Focused window, main window, then the focused control's window.
5. Direct children of the app, including some LibreOffice documents.
6. A private macOS lookup across Spaces, capped at 250 ms.

Before input that could type or paste, [password checks](../src/passwords.ts) query live focus.
See [coverage and exceptions](../SECURITY.md#password-fields).

## 4. Focus and your keyboard

Accessibility actions and process-specific events let Vixi work behind your window without
moving your pointer. Some apps ignore background input.

### One keyboard per app

Each app has one [key window](../native/app/KeyWindow.swift). Behind your app, Vixi can switch
between the agent's windows. Within your app, targeting another window would redirect your
typing. `checkKeyboard` returns `user_active` if you're in another window or Vixi can't tell
which one you're using.

Vixi checks before each step and again before sending input. The native app checks each key,
click and stroke.

### Steps that need the front

When the driver reports background input failed or a field won't accept focus, one agent at
a time can borrow the front.

1. Wait for 1.5 seconds of inactivity. After 20 seconds without a pause, return `user_active`.
2. [Hold your keys](../native/app/KeyHold.swift) in memory. If that fails, for example during
   secure entry, return `user_active`.
3. Perform the step and restore your window unless you switched away or pressed **Take over**.
4. Replay keys only after confirming your exact window has focus. Otherwise discard them.

After 5 seconds the hold expires, buffered keys are dropped and new keys reach whatever has
focus. Menus can outlast the hold, so menu commands run in the background or fail. Only
`computer_app` with `focus` deliberately leaves a window in front.

### Clicks in front

Foreground clicks hit screen coordinates. Vixi checks them in three steps.

1. **Check cover.** For pixel clicks, [`SkyLight.coverAt`](../native/app/Target.swift) checks
   for another same-app window or a higher layer over the point.
2. **Click directly** if clear. The driver activates and clicks together
   (`delivery_mode: "foreground"`).
3. **Raise and recheck** for a covered point, missed focus or other foreground steps.
   [`Desk.raise`](../src/desk.ts) brings the window forward. Any covering window except the
   overlay now blocks the click. Drags require both endpoints clear.

If the driver can't confirm focus returned, the click may have landed. Vixi reports the
uncertainty and never clicks again automatically.

### Apps that jump to the front

[FrontGuard](../native/app/FrontGuard.swift) sends apps back when they take focus on their own,
from the first step until a minute after the last. It respects clicks, the app switcher, Space changes and
Spotlight. A third-party launcher may go unrecognised until you click the window or take over.
A key pressed before focus returns can go missing or reach the agent's app.

### Menus that take your keys

A background menu in a Save dialog can intercept typing. Vixi checks every 10 ms.
[KeyDetour](../native/app/KeyDetour.swift) forwards keys to your app, closing the menu first
for system shortcuts like Command-Tab that macOS otherwise ignores. A key can slip through
before detection. Menus you open yourself keep the keyboard.

## 5. When a batch stops halfway

The first failure stops execution without rollback. Check [the outcome](PROTOCOL.md#tool-outcomes)
before resuming. A partially executed step can already have changed the document.

## 6. The cursor

The [cursor](../src/pointer.ts) glides for 260–450 ms. The daemon waits the reported duration
(up to 800 ms) before sending input. Reduce Motion makes it jump. Untargeted typing uses the
focused control's location when available.

The overlay sits above its window and below any other that covers it. One that comes over it can
have the border on it for a single frame. Buttons leave keyboard focus alone. Minimized windows,
fully covered windows and windows on other Spaces skip the wait unless someone watches
[live](#9-live-preview). Work continues after an overlay crash or 1.5 seconds without a reply.

No panel is seen without its window. On macOS the [window server](../native/overlay/WindowServer.swift)
tells the overlay when a window moves, is raised, hides or closes, and when it comes to a Space or
leaves one. It does not tell when a window fades out or begins to minimize, or when Mission Control
takes it from its place, so there is a small look at every frame while the user could see the window,
and one at everything four times a second in case an event is missing. A look begins with one question
about the window and the border together, and does not keep the overlay from hearing the next event: a
busy window server answers late, and an answer from before the window left its Space no longer counts.
The order of the windows is asked for in the same way, but not while the window moves: that can hold the
border back for half a second. A panel is transparent until it is above its window and on the same
Spaces, and the window still in its place. All leave the screen with one message that needs no answer.
This uses private functions of macOS: without them the looks have to do, and the overlay follows only on
the user's Space.

## 7. Drawing, keys and empty-tree apps

**Pen.** The driver drags in straight lines. [`draw`](../src/pen.ts) sends a path to the
[native pen](../native/app/Pen.swift) as one press, successive moves and one release. `smooth`
fits a curve through the points. Waiting for the app after each move prevents clipped corners.
An unchanged picture returns `no_visible_change`.

**Keys.** The driver takes roughly a third of a second per key and can turn shortcuts into
misdirected menu commands. Vixi sends untargeted keys itself, addressing the macOS process
hosting Open and Save dialogs directly.

**Blender and games** often expose no controls. Agents use screenshots. Vixi mimics hardware,
moving before each mouse press and sending Shift as a separate key.

**LibreOffice** accepts pixel clicks on a sheet only in front. If the app reports a cell
address, Vixi uses it in the background, first returning focus from any chart being edited.

## 8. Small reads

[Outlines](../src/outline.ts) put each table row on one line and drop layout, scroll bars and
empty cells. Replies mark additions (`+`), changes (`~`) and removals (`-`). When changes reach 60%
of the outline's size, Vixi sends the whole outline. Screenshots appear on request or when
there's nothing to read.

If an app replaces its process during startup, macOS can retain a dead connection. Vixi
restarts the driver without losing refs.

## 9. Live preview

The chat shows the window an agent works in as it is, in clients with
[MCP Apps](https://github.com/modelcontextprotocol/ext-apps). The
[preview](../src/preview) is the same as in Vixi for Chrome, which
[explains it](https://github.com/AradHajari/vixi-chrome/blob/main/docs/PREVIEW.md). With
`mcp --chrome`, windows and tabs share one card.

- [`Look.swift`](../native/app/Look.swift) takes the pictures inside the app that has Screen
  Recording. It snapshots the window with what belongs to it: its sheets, its menus and Vixi's overlay,
  so the border and the cursor in the picture are the real ones. Other windows of the app are not in it.
  The window is whole in it, also where it reaches over the edge of the screen.
- On Windows, [`look.rs`](../native/platform/windows-helper/src/look.rs) uses Windows Graphics
  Capture for the window, its dialogs and menus and that window's overlay panels. It combines
  their pixels in stacking order, even when another app covers the window. Each watched window
  has its own worker. Its capture sessions close two seconds after the last request.
- [`Views`](../src/views.ts) decides in the daemon which windows a session may see. Stop, Take over,
  a handoff, a blocked or protected app, a private file and the lock screen each end the picture at
  once. While somebody looks, a window that changes is checked again and again. The checks take up a
  quarter of the time at most.
- Capture starts only when somebody looks, and for one small picture a second after a call and again after
  five: the last one [stays in the card](https://github.com/AradHajari/vixi-chrome/blob/main/docs/PREVIEW.md#when-the-work-is-over)
  when the work is over.
- The floating window on [macOS](../native/overlay/Floating.swift) and
  [Windows](../native/platform/windows-overlay/src/floating.rs) shows the same picture when the user
  sees neither the chat nor the real window. The overlay checks what is visible and
  [asks for pictures](PROTOCOL.md#floating-window) only while it shows them.

Run `npm run test:overlay` to check the overlay with real windows. On Windows the
[live check](../test/live/overlay.cs) samples the panels every few milliseconds while the target
is hidden, cloaked, minimized and restored. It also tests a second virtual desktop if one is available.
On a Mac the [live check](../test/live/overlay.swift) films its own windows while one of them is moved,
minimized, hidden, closed, taken to another Space or to full screen, or its app killed. It fails when a
border is on the screen without its window for more than 34 ms, or 60 ms as Mission Control opens.

A separate [stream](../src/stream.ts) lets a viewer follow one window over the daemon socket.
[Stream rules](PROTOCOL.md#streams) cover pacing, acknowledgements and resubscribing.

## 10. macOS permissions

macOS remembers path and signature. [`setup`](../src/driver/macApp.ts) keeps the path stable,
rebuilding on changes to the driver path, native launcher, icon, app settings or signing
identity. Reusing `VIXI_SIGN_IDENTITY` preserves permissions across builds. Ad-hoc builds can
prompt again. Setup requests permissions in sequence, though recording can trigger another prompt.

## 11. Where to look in the code

- [Approvals and auditing](../src/consent.ts) and [local approval page](../src/consentPage.ts)
- [Window controls](../src/control.ts) and [handoffs](../src/handoff.ts)
- [Driver integration](../src/driver) and [wire protocol](PROTOCOL.md)
