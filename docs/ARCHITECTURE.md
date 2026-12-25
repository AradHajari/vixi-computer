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
                              │ stdin/stdout       │ driver.sock          │ app.sock
                              ▼                    ▼                      ▼
                       vixi-overlay         ┌───── Vixi Computer Use.app ──────┐
                       outline, cursor,     │  cua-driver          Vixi's own  │
                       bar; no permissions  │  reads, clicks,      pen, focus, │
                                            │  keys, captures      your front  │
                                            └──────────────────────────────────┘
```

- **`cli.mjs mcp`** is what your MCP client starts, once per session. It checks arguments, asks you for approvals, and passes
  calls on. It starts the daemon if there is none, with a short list of environment variables, so the daemon never sees the
  agent's API keys.
- **`cli.mjs serve`** is the daemon that all sessions share. It outlives them, so that two agents can work at once and your
  permissions stay granted. Ten minutes after the last client leaves, it ends, and everything below it with it.
- **`Vixi Computer Use.app`** is the only part macOS gives Accessibility and Screen Recording to. `vixi-computer setup` makes
  it on your Mac from the pinned [cua-driver](https://github.com/trycua/cua) release and Vixi's own part
  ([`native/app`](../native/app)). The driver reads and operates apps that say what is in their windows. Vixi's part does what
  the driver can't: it draws, works in windows whose app says nothing, knows which window has the keyboard and moves it
  between two windows of one app, and keeps the apps agents work in behind yours.
- **`vixi-overlay`** ([`native/overlay`](../native/overlay)) draws. It has no permissions and sends no input.

On Linux and Windows the daemon talks to cua-driver directly, and there is no overlay and no pen yet.

## 2. One call, start to end

`computer_act { steps: [{ tool: "type", ref: "B2", text: "4.50\n5.20", window_id: 41 }, { tool: "click", ref: "e12" }] }`

1. **Arguments** ([`tools.ts`](../src/tools.ts)). Unknown fields, unknown step tools, more than 50 steps: refused before
   anything runs.
2. **Window** ([`windows.ts`](../src/windows.ts)). The app's main window is the one an agent means when it names only the app:
   shown, titled, largest. Helper windows that an app never shows are left out.
3. **Permission** ([`policy.ts`](../src/policy.ts), [`consent.ts`](../src/consent.ts), [`leases.ts`](../src/leases.ts)).
   Password managers and system prompts are never touched. Protected apps ask you every time. Then the call takes the lease of
   every window it names, so no other agent writes to them.
4. **What the steps refer to** ([`windowMemory.ts`](../src/windowMemory.ts)). A ref belongs to one thing in one window for as
   long as it is there. A pixel belongs to the last picture, and is refused once the window has another size.
5. **Cursor, then step, one after the other** ([`steps.ts`](../src/steps.ts), [`pointer.ts`](../src/pointer.ts)). For each
   step the overlay is told the target and answers how long its glide takes. When the cursor arrives, Vixi makes sure that no
   text goes to a password field ([`passwords.ts`](../src/passwords.ts)), and sends the step. See section 3.
6. **Which window is next.** A step that names no window goes where the one before it was. When a click, a key or a menu opens
   a dialog, the next step goes there, after the same checks, and when the dialog closes, back to the window beneath.
7. **What came of it** ([`reader.ts`](../src/reader.ts)). The answer has what changed in each window, and all of a dialog
   that opened. Text from the screen is redacted and marked as untrusted. After a step that failed the answer has it too, so
   the agent can go on without another look.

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
- **An app that puts itself in front is sent back** ([`FrontGuard.swift`](../native/app/FrontGuard.swift)). Some do so when they
  open a window, seconds after the click that asked for it, and what you are typing would go on in there. From an agent's first
  step in an app until a minute after its last, macOS tells Vixi when that app comes to the front, and Vixi gives the front
  back, usually within 50 ms. A key pressed in between is lost. Unless it was you: a click, the app switcher, another Space or
  Spotlight right before counts as your choice. An app opened in another way, such as by a launcher you installed, goes back
  until you click its window or press Take over.
- **What you type does not go into the agent's menu** ([`KeyDetour.swift`](../native/app/KeyDetour.swift)). A menu can take the
  keyboard from behind your window, as those in macOS's Open and Save dialogs do, and what you type would then pick something in
  it. macOS does not tell anyone. So while an agent works in an app, Vixi asks every 10 ms who has the keyboard, which takes 0.03
  ms. The menu closes if it loses the keyboard, so Vixi lets it keep that, and sends each of your keys on to the app you are in
  until the menu is closed. macOS takes none of its own shortcuts while a menu has the keyboard. So for one of those, such as the
  app switcher's or Spotlight's, Vixi closes the agent's menu and then sends it on. A menu that you open there yourself gets your
  keys. The driver has a guard of its own for the apps it works in, but does not know the process of those dialogs.
- **One keyboard per app** ([`KeyWindow.swift`](../native/app/KeyWindow.swift)). Text that is sent to an app goes to the app's
  key window, whichever window it was meant for. So before a step types in another window of the same app, Vixi tells the app
  that it has stopped being active, waits until it says so itself, and makes the other window the key one. The app takes itself
  for active until the agent is done with it, and you see none of it. If the app is the one you are typing in, your keys would
  move along. So Vixi waits for a pause of 1.5 seconds first, and as soon as you go on it finishes the step it is at, gives your
  window the keyboard back, and does the next one in your next pause.
- **Some steps need the front.** A few apps ignore background input. Only when the driver says so does Vixi bring the window
  forward: one agent at a time, after 1.5 seconds without input from you, and with your window restored afterwards. A click
  in front goes to whatever is on the screen at that place, so Vixi makes sure that the window has come before it clicks, and the
  step fails if it has not. If you don't pause within 20 seconds the agent gets `user_active`, and hears how many of its steps
  ran.
- **What you type in that moment is still yours** ([`KeyHold.swift`](../native/app/KeyHold.swift)). Vixi holds the keys back
  while the agent's window is in front, which is under a second, and sends them on in the same order when yours is there again.
  They go to your window or nowhere. After 5 seconds it holds back no more, so that nothing can leave you without a keyboard.
  It keeps them in memory only and doesn't look at them. macOS shows nobody the keys for a password field, so while you are in
  one Vixi takes the front only after 30 seconds without input.
- **Your input is told apart from the agent's.** What is posted to a process does not count as yours, and what a step does in
  front is timed, so that an agent never waits for itself.
- **System prompts only appear during `setup`.** The one thing that used to take the keyboard at first use was macOS asking for
  a permission. `setup` raises each of those prompts, one after another, while you expect them.

## 5. The pen, the keys, and apps that say nothing

cua-driver drags in straight lines, so a curve would be many short strokes with visible joints. A `draw` step sends the
whole path to the app's pen instead: one press, a move for every 4 pixels, one release. Points in between come from a
Catmull-Rom spline when `smooth` is on. An app that is still busy with one move gets only the last of those that came
meanwhile, because macOS makes them one, and its circles become polygons. So the pen puts an event of another kind between
two moves, a scroll by nothing in no window, which keeps them apart. After each it waits until the app answers again and only
then reports its position, so the cursor is where the ink is. In a slow app it leaves out points on straight parts and none
around a bend.

Keys that name no field also go straight to the app ([`Keys.swift`](../native/app/Keys.swift)): the driver takes about 0.3
seconds for each and Vixi 0.03, and the driver turns a shortcut such as cmd+A into the menu command, which may act on something
else than the field with the keyboard. What is in a file dialog belongs to another process, so the keys go to that one, if it
is the one of macOS. No key goes to any other process than the app's own.

Blender and many games draw everything themselves and tell macOS nothing. The driver has nothing there to click or to check
its typing against, so Vixi's own part clicks and types there ([`Click.swift`](../native/app/Click.swift)) the way hardware
would: the mouse moves before every press, and Shift goes down and up as a key of its own. In between are apps like Krita,
which name their fields but not the one with the keyboard. There Vixi clicks the field and then types. An app that lets macOS
tell it when the pointer enters a part of its window, rather than reading the events, does not notice a `hover` in the
background.

LibreOffice takes a click on a point of a sheet only in front. But it says which cell is at that point, and a cell can be
reached by its address, so that is what Vixi does with such a click, unless a formula is open that the click is for. A chart
that is being edited there keeps the keyboard, and only a click beside it ends that, which would need the front. So before Vixi
goes to a cell it presses F6 until the address box has the keyboard, enters an address there, which takes the keyboard to the
sheet, and closes the chart with Escape.

After the strokes Vixi compares the window with a picture from before. If nothing changed, the step fails with
`no_visible_change` instead of letting the agent believe it drew something.

## 6. Small reads

Most of what computer use costs is the model reading the screen again and again, and taking a turn to do so.

- **An outline of Vixi's own** ([`outline.ts`](../src/outline.ts)). The driver's list of a window has a line for every
  scroll bar, split view and empty cell. Vixi drops what is of no use, puts things of one kind on one line, writes a sheet by
  its rows and leaves out the empty cells. That makes it a fifth to a tenth as long.
- **Refs that last.** Each read is matched with the one before, so a button stays `e12` until it is gone, and an agent can
  plan several calls from one look. The driver's own numbers change with every read.
- **Changes instead of reads.** Every `computer_act` answers with what is new (`+`), different (`~`) and gone (`-`) since the
  agent last knew the window. There is hardly ever a reason to observe after acting.
- **Pictures only where they help.** A picture costs as much as a thousand words. It comes when it is asked for, or when the
  window has nothing to read, as with apps that draw everything themselves.
- **Fifty steps, several windows, one call.**

A cell is named by its address, so an agent can fill `B2` without having seen it. Vixi types the address in the sheet's name
box, and types nothing if something else, such as a chart that is being edited, would get the text.

An app that replaces its own process while it starts, as LibreOffice does the first time, leaves macOS with a dead
accessibility connection to it for as long as the asking process lives. The window then looks empty. The reader recognises the
error behind that and starts the driver again, once calls that are under way are done; refs outlast it.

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
streamed. Each frame includes a fresh check of the window owner and its accessibility data. The stream ends if the
window changes process, shows a recognised private file, becomes unreadable, or passes to the user for a handoff.
The viewer receives no accessibility data. A new subscription is needed after Stop or Take over.

## 9. Where to look

| For                                           | Read                                                                                                                                                                                                                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tools, their descriptions and argument checks | [`src/tools.ts`](../src/tools.ts)                                                                                                                                                                                                                                    |
| A call from start to end                      | [`src/engine.ts`](../src/engine.ts), [`src/steps.ts`](../src/steps.ts)                                                                                                                                                                                               |
| What an agent reads of a window               | [`src/outline.ts`](../src/outline.ts), [`src/reader.ts`](../src/reader.ts)                                                                                                                                                                                           |
| Permission, leases, the driver                | [`src/desk.ts`](../src/desk.ts)                                                                                                                                                                                                                                      |
| Which apps are blocked or protected           | [`src/policy.ts`](../src/policy.ts)                                                                                                                                                                                                                                  |
| Approvals and the audit log                   | [`src/consent.ts`](../src/consent.ts), [`src/consentPage.ts`](../src/consentPage.ts)                                                                                                                                                                                 |
| Who has a window: agent, or you               | [`src/control.ts`](../src/control.ts), [`src/leases.ts`](../src/leases.ts)                                                                                                                                                                                           |
| The cursor's timing and words                 | [`src/pointer.ts`](../src/pointer.ts), [`src/labels.ts`](../src/labels.ts), [`src/words.json`](../src/words.json)                                                                                                                                                    |
| What is drawn                                 | [`native/overlay`](../native/overlay)                                                                                                                                                                                                                                |
| The pen                                       | [`src/pen.ts`](../src/pen.ts), [`native/app/Pen.swift`](../native/app/Pen.swift)                                                                                                                                                                                     |
| Keeping the front and the keyboard yours      | [`src/frontGuard.ts`](../src/frontGuard.ts), [`native/app/FrontGuard.swift`](../native/app/FrontGuard.swift), [`KeyHold.swift`](../native/app/KeyHold.swift), [`KeyDetour.swift`](../native/app/KeyDetour.swift), [`KeyWindow.swift`](../native/app/KeyWindow.swift) |
| Downloading the driver and making the app     | [`src/driver/fetch.ts`](../src/driver/fetch.ts), [`src/driver/macApp.ts`](../src/driver/macApp.ts)                                                                                                                                                                   |
| Every message between the parts               | [PROTOCOL.md](PROTOCOL.md)                                                                                                                                                                                                                                           |
