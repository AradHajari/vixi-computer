# Security

Vixi Computer Use lets an AI agent read and operate apps on your computer. This page covers what it
blocks, how it does that, and where the protection ends.

## Report a vulnerability

[Open a private report](https://github.com/AradHajari/vixi-computer/security/advisories/new) on
GitHub. Please don't use a public issue. Include the steps to reproduce it and your version, which
`node dist/cli.mjs` prints. You'll get an answer within a week.

## What an agent can reach

An agent can be wrong, and text on the screen can talk it into things. These limits apply either
way.

| What                                                                                        | Rule                                                                           |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Known password managers, system permission and sign-in prompts                              | Always blocked                                                                 |
| Vixi, T3 Code and cua-driver                                                                | Always blocked, so an agent can't press its own Stop or approve its own access |
| Apps in your `blocked.json`                                                                 | Always blocked                                                                 |
| Windows that show a recognised private file                                                 | Not read, used or shown                                                        |
| Known terminals, System Settings, Apple Mail, Messages, Script Editor, Automator, Shortcuts | Ask every time                                                                 |
| Apps with a word starting with "bank" in their name or id                                   | Ask every time                                                                 |
| The clipboard, force-quitting an app, a picture of the full screen                          | Ask every time                                                                 |
| Every other app                                                                             | Allowed, unless you set `VIXI_COMPUTER_APPROVAL_MODE=ask`                      |

### Blocked apps

The built-in list has 1Password, Bitwarden, Dashlane, Proton Pass, LastPass, KeePassXC, Enpass,
NordPass, Keeper, Apple Passwords and Keychain Access. It also has `loginwindow`, `SecurityAgent`
and the other system prompts named in [`src/policy.ts`](src/policy.ts). Vixi matches the app id and
name that the system reports, not what the agent calls the app.

It is a list of names. A password manager that isn't on it, or one that runs as a browser extension,
is not blocked. Neither are other agent apps, such as Cursor, VS Code or Claude. Add what you need
to `~/.vixi-computer/blocked.json`, by app id and name:

```json
{ "com.apple.TextEdit": ["TextEdit"] }
```

It applies from the next call on, and to a running live view from its next frame. If the file can't
be read, tool calls fail until you fix or remove it.

### Private files

Vixi looks for `.env` files, keys, keychains, exported passwords, recovery codes and settings files
that usually hold credentials ([`src/private.ts`](src/private.ts)). It goes by the window's title,
its document, the tab in front, the address of a page, and the file selected in a file manager. In
mail and chat apps it checks only the title and the document, because subjects and messages can
mention anything.

On macOS this check runs at every read and before every step except `wait`. Vixi asks the app live
for the window's document (`AXDocument`), and for a sheet it asks about the window underneath too.
If the app doesn't give a clear answer, Vixi refuses the window.

### Full-screen pictures

They always need your approval. Vixi refuses one while a blocked password manager, a system prompt,
an app from your `blocked.json` or a recognised private file is on the screen. It checks before and
after taking the picture.

Vixi and T3 Code are an exception: agents can't operate them, but they can appear in the picture. So
can terminals, Mail and anything else that is only on the "ask every time" list.

### Steps

An agent picks from 12 kinds of steps with fixed arguments ([`src/tools.ts`](src/tools.ts)).
Anything else that cua-driver can do, such as running scripts, has no tool. Every window and dialog
that a step reaches goes through the same checks as the first one.

### Approvals

| Answer                 | Lasts                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| Allow once             | One call for that app, window and action, within 5 minutes                               |
| Allow for this session | Until 30 minutes without use, 8 hours in total, or the end of the session                |
| Always allow           | Until you run `node dist/cli.mjs revoke <app>`. Not offered for what must ask every time |
| No answer              | The request expires after 5 minutes                                                      |

Each MCP connection is its own session. Closing the client or stopping the session clears its
approvals, except "Always allow". The Stop button on a window doesn't. A "Deny" keeps that app and
permission reason closed to the session for 30 minutes (for example, denying a force-quit does not
deny ordinary access).

### Password fields

Before a step types, sets a value, uses a menu or presses a shortcut, Vixi checks whether a password
field would get it ([`src/passwords.ts`](src/passwords.ts)). If so, nothing is sent and the agent
has to hand over to you. If the app doesn't say where the keyboard is, one password field anywhere
in the window is enough to refuse—unless the step explicitly targets a non-password field with a
live token.

This works for fields that the app marks as secure, or names like one ("password", "PIN" and
equivalents in several languages). A password box that an app draws itself, without telling the
accessibility system, looks like any other part of the window.

### Stop and Take over

Both buttons are on the window. They end the agent's call and lift the pen. Input that has already
reached the app is not undone.

- After **Stop**, calls on that window are refused for two minutes, or until you dismiss it.
- After **Take over**, they are refused until you hand the window back, or for 15 minutes.
- Cancelling in your MCP client ends that one call. Closing the client ends all of its work.

## What an agent can see

- **Window titles.** `computer_list` returns the titles of all open windows except those of blocked
  apps, without asking you. That includes apps that otherwise ask every time, so a mail subject in a
  title is visible. Recognised secrets are removed, and the name of a private file is replaced with
  "a private file".
- **Text.** Private keys, tokens, common API keys and secret URL parameters are removed from window
  and clipboard text ([`src/redact.ts`](src/redact.ts)). This is pattern matching and will miss
  some. The text is quoted and marked as untrusted, which helps a model ignore instructions in it
  and guarantees nothing.
- **Screenshots are not redacted.** A secret you can see in the window is in its picture.

## What Vixi sees of your keyboard

While an agent works in an app, and for a minute after, Vixi has to tell your app switches from ones
the app makes by itself.

- **Switch detection.** A listen-only event tap sees clicks, modifier keys and key presses. For a
  key press it checks for Command with Tab, backtick or Space, and Control with an arrow or Space.
  It discards every other key code. It doesn't log or store what you type
  ([`FrontGuard.swift`](native/app/FrontGuard.swift)).
- **Held keys.** When a step needs the front window, your keys are held in memory for up to five
  seconds and then sent to your window. If Vixi can't confirm that your window is back, it discards
  them ([`KeyHold.swift`](native/app/KeyHold.swift)).
- **Forwarded keys.** While an agent has a menu open, your keys are passed on to your app and
  checked for macOS shortcuts on the way ([`KeyDetour.swift`](native/app/KeyDetour.swift)).

None of it is written to disk.

## What is on your disk

Everything is in `~/.vixi-computer`, a real directory that only your account can open (`0700`).

- **Audit log.** `audit.jsonl` records sessions, apps, windows and the kinds of steps, without the
  text that was typed. At 10 MiB it is renamed to `audit.jsonl.1`, which replaces the previous one.
  Logging and rotation are best effort: a failed write never blocks an action, and a batch that you
  stop halfway may have no entry.
- **Sockets.** `daemon.sock`, `app.sock` and `driver.sock` are open to your account only. Windows
  uses a named pipe with your user name in it, and another account on the same computer could take
  that name first.
- **Approval page.** MCP clients that can't show a question get a link to a page on `127.0.0.1`.
  Each link has a random 192-bit token, works for one decision and expires after five minutes.
  Approval `POST` requests are checked against cross-site origins and the page can't be put in a
  frame (a `GET` with the valid token still loads the page). An agent that also controls your
  browser through another tool could open it, so a client with built-in questions (MCP elicitation)
  is safer. Vixi itself refuses to work in that page.

## What gets installed

- `setup` downloads one pinned cua-driver release and checks its SHA-256 before unpacking it
  ([`src/driver/pin.ts`](src/driver/pin.ts)). Its telemetry and update check are turned off.
- The app that gets the macOS permissions is built on your Mac from that release and this
  repository.
- There are no npm dependencies at run time.
- The daemon starts with a short list of environment variables, so it doesn't get your agent's API
  keys.

## Linux

Linux support is experimental, and Vixi refuses what it can't check:

- The desktop must be unlocked and active according to `loginctl`.
- An app process may have only one window, because the driver can mix up several.
- Typing needs a field that an extra [accessibility check](native/linux/check-window.py) can confirm
  as safe. Some ordinary fields look like password fields and are left to you.
- Full-screen pictures are off on Wayland, where Vixi can't see every window.

## What it can't protect

- **The agent acts as you** in the apps you allow, and can do what you can do there. Keep your MCP
  client's own confirmations on for anything you can't undo.
- **Programs that run as you can use the sockets.** They can send tool calls, watch windows that
  aren't blocked, answer approvals, and use Vixi's Accessibility and Screen Recording permissions
  through its app. If that worries you, run `node dist/cli.mjs stop` when you're done. The daemon
  also ends ten minutes after the last client disconnects.
- **Focus can still move.** Some steps need the front window for a moment. If one takes longer than
  five seconds, your held keys are dropped and new ones go to whatever has focus. An app that jumps
  to the front by itself is sent back, but a key pressed in that gap can be lost or land in the
  wrong app.
- **An open menu can catch a key.** macOS may give your keyboard to a menu that an agent opened
  behind your window. Vixi checks every 10 ms and forwards your keys from then on. A key pressed
  before that goes to the menu. So may what you type into a password field, because macOS hides
  those keys from Vixi.
- **Private files are recognised by name.** Secrets in `notes.txt`, or printed in a terminal, are
  not noticed. Vixi also has to believe what an app says: one that wrongly reports no document gets
  through, unless something else in the window names the file.
- **The password check covers typing.** It doesn't cover every way to move text, such as dragging it
  or using Paste in a context menu.
- **Other tools have their own access.** A shell or file tool next to Vixi isn't bound by these
  rules.
- **`--device` only compares host names.** Two computers can share one. Check which computer you're
  on before you approve something.
