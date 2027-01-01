# Security

## Report a vulnerability

[Report privately on GitHub](https://github.com/AradHajari/vixi-computer/security/advisories/new).
Include reproduction steps and the version printed by `node dist/cli.mjs`. Please keep it out of
public issues and pull requests. Expect a reply within a week.

## What an agent can reach

Vixi blocks [listed apps](#blocked-apps), system permission and sign-in prompts, and windows
showing [recognised private files](#private-files). You can't approve access to them.

| Access                     | When Vixi asks                                                     | Approval choices                               |
| -------------------------- | ------------------------------------------------------------------ | ---------------------------------------------- |
| Ordinary apps              | Only in `VIXI_COMPUTER_APPROVAL_MODE=ask`, unless already approved | **Allow for this session** or **Always allow** |
| Protected apps and actions | Every time, even in `auto` mode                                    | **Allow once**                                 |

**Protected apps** include known terminals (Terminal, iTerm2, Windows Terminal, ConHost, etc.),
System Settings, Registry Editor, Task Manager, Apple Mail, Outlook, Messages, Script Editor,
Automator, Shortcuts and apps with a word starting with "bank" in their name or ID.
**Protected actions** include clipboard reads and writes, force-quitting and full-screen captures.

On **Windows and Linux**, Vixi enforces strict zero-cursor/zero-keyboard-steal by default
(`canForeground: false`). Foreground `SendInput` escalation on Windows is off unless explicitly
enabled with `VIXI_ALLOW_FOREGROUND=1`. Desktop lock checks fail closed on all three platforms
(`mac_locked` on macOS, `desktop_locked` on Windows via `WTSConnectState`/`OpenInputDesktop`, and
`loginctl` on Linux).

## What it can't protect

**Text on the screen can mislead an agent.** The agent acts as you in every app it can use.
Keep your MCP client's confirmations on for irreversible actions. Other tools, including shells
and file tools, have their own access.

- **Any process running as you can use the sockets.** It can call tools, watch eligible windows,
  answer approvals and use the app's Accessibility and Screen Recording permissions. Run
  `node dist/cli.mjs stop` when done. Otherwise the daemon exits ten minutes after the last
  client disconnects.
- **Keys can go astray.** A slow step, an app taking focus or a background menu can lose keys or
  send them to the wrong app. macOS can hide password keystrokes from Vixi, so even those can
  reach a menu. See [how focus works](docs/ARCHITECTURE.md#4-focus-and-your-keyboard).
- **Private files are matched by name only.** Secrets in `notes.txt` or terminal output can slip
  through. If an app wrongly reports no document, Vixi needs another clue to catch the filename.
- **Password checks can miss** dragged text and context-menu Paste.

<a name="linux"></a>

[Linux has additional limits](README.md#linux). [`--device`](README.md#more-than-one-computer)
only compares hostnames. Check the computer before approving.

## Blocked apps

Vixi checks the system's app ID and name against [the built-in list](src/policy.ts).

- 1Password, Bitwarden, Dashlane, Proton Pass, LastPass, KeePassXC, Enpass, NordPass, Keeper,
  Apple Passwords and Keychain Access.
- `loginwindow`, `SecurityAgent`, Windows `LockApp`/`LogonUI`/`SecHealthUI`/`CredWiz`/`KeyMgr`,
  Linux `gnome-shell`/`kwin_wayland`/`polkit`, and other listed system prompts.
- Vixi, T3 Code, `vixi-helper`, and `cua-driver`, so the agent can't approve itself or press its
  own Stop button.

Unlisted password managers, browser extensions and other agent apps such as Cursor, VS Code and
Claude aren't blocked. Add apps by ID and name in `~/.vixi-computer/blocked.json`.

```json
{ "com.apple.TextEdit": ["TextEdit"] }
```

Changes apply on the next call or live frame. If the daemon can't read the file, it refuses tool
calls and ends streams until you fix or remove it.

### Private files

[Filename checks](src/private.ts) cover `.env` files, keys, keychains, exported passwords,
recovery codes and settings that commonly contain credentials. Vixi checks the title, document,
active tab, page URL and file manager selection. In mail and chat, only the title and document
count, since messages can mention arbitrary files.

On macOS, Vixi [checks the document](docs/ARCHITECTURE.md#3-checks-before-every-step) at every
read and before each step except `wait`, including the parent of a sheet. An inconclusive check
blocks access.

### Steps and app bridges

Only [12 step types with fixed arguments](src/tools.ts) are available. There's no tool to run
driver scripts. Every new window and dialog gets the same checks.

When the optional Windows/Linux app bridges are active:

- **Krita bridge** (`native/bridges/krita/`) binds only to `127.0.0.1`, requires a per-process
  256-bit token in `~/.vixi-computer/bridges/krita-<pid>.json` (`0600` on POSIX), binds every
  operation to the authorized window's document title, exposes only fixed painting primitives (no
  arbitrary code execution), and only saves the already-open document in place.
- **LibreOffice Calc UNO bridge** (`native/bridges/calc/`) spawns only verified LibreOffice/system
  Python paths, requires an exact window-title match (never falling back to another open workbook),
  runs password checks before unqualified typing, and restricts `.ods` saves to a canonicalized
  approved directory (`VIXI_CALC_SAVE_DIR`, default `~/Desktop`).

## Approvals

Requests expire after **5 minutes**. A one-time approval covers one call for that app, window and
action within 5 minutes. Denial blocks the same app and reason for 30 minutes in that session.
Denying a force-quit still permits ordinary access.

Each MCP connection starts a session. Session approvals expire after 30 minutes idle, 8 hours
total or session end, whichever comes first. Permanent approvals survive until
`node dist/cli.mjs revoke <app>`.

### Stop and Take over

[Both controls](README.md#staying-in-control) end the current call and lift the pen. They leave
approvals intact. Cancelling in the client ends one call. Closing it ends all its work and clears
temporary approvals, as does stopping the session.

## Password fields

Before typing, setting values, invoking menus or pressing shortcuts, Vixi
[checks the keyboard target](src/passwords.ts). A password field triggers a handoff without
sending input. If focus is unknown, any password field in the window blocks the step unless it
explicitly targets a non-password field with a live token.

Vixi recognises secure fields and names like "password" or "PIN" in several languages.
Custom-drawn fields invisible to accessibility can escape detection.

## What an agent can see

- **Window titles** appear in `computer_list` without asking, including protected apps' titles
  such as mail subjects. Blocked apps are omitted. Vixi removes recognised secrets and replaces
  private filenames with "a private file".
- **Window and clipboard text** goes through [pattern matching](src/redact.ts) for private keys,
  tokens, common API keys and secret URL parameters. It misses some. Quoting screen text as
  untrusted data can't guarantee the agent ignores instructions in it.
- **Screenshots are not redacted.** Visible secrets appear in the image.

### The live preview

In T3 Code, Vixi and other apps that show MCP Apps, the chat has a live picture of the window your
agent works in. When you see neither the chat nor that window, a small floating window has it. Both
are on macOS and Windows.

- **Everyone who has the chat open sees it**, on every device. The window is shown as it is on your
  screen and **not redacted**.
- **Take over**, **Stop**, a handoff, blocked and protected apps, private files and the lock screen
  remove the picture at once.
- **An app that opens a private file without a new title or document**, such as in a tab of an
  editor, can show it until [the next check](docs/PROTOCOL.md#views), about a second later.
- **The last picture stays in the chat** when the work is over, one per card. The agent's server
  keeps it in memory, for the last 20 cards and until the chat's agent stops. There is none of a
  window that you had taken over or been handed, that Vixi may not show, or that somebody else had
  by then. It is what the agent left, or in a card that was open, what that showed last.
- **Vixi writes no picture to disk**, and the agent's model does not get them. Its own screenshots are
  separate.
- The floating window hides when Vixi notices that the screen is shared or recorded, and asks the
  system to leave it out of captures. `node dist/cli.mjs float off` turns it off.

### Full-screen pictures

Before and after capture, Vixi checks for blocked password managers, system prompts, user-blocked
apps and recognised private files. Any of these prevents delivery. Vixi, T3 Code and protected
apps such as Terminal and Mail can appear in the picture.

## What Vixi sees of your keyboard

During work in an app and for one minute afterwards, a [listen-only event tap](native/app/FrontGuard.swift)
sees clicks, modifiers and key presses, to detect app switches. It checks only for Command with
Tab, backtick or Space and Control with arrows or Space, and discards every other key code.

When a step needs the front, your keys are [held in memory](native/app/KeyHold.swift) for up to
5 seconds, then sent to your window. Vixi discards them if it can't confirm your window is back.
[Menu forwarding](native/app/KeyDetour.swift) checks shortcuts as keys pass through. Vixi never
writes these keystrokes to disk.

## What is on your disk

`~/.vixi-computer` is a real directory restricted to your account (`0700`).

- `audit.jsonl` records sessions, apps, windows and step types without typed text. At 10 MiB it
  replaces `audit.jsonl.1`. Logging and rotation can fail without blocking work. Interrupted
  batches may leave no entry.
- `daemon.sock`, `app.sock` and `driver.sock` are restricted to your account. On Windows another
  account could claim the username-based pipe name first.
- Clients without MCP elicitation get a one-use `127.0.0.1` approval link with a random 192-bit
  token valid for 5 minutes. The page blocks framing and checks `POST` origins. A valid `GET`
  still loads it. Vixi refuses to operate the page, but another browser tool could open it.
  Prefer built-in approval prompts.

## What gets installed

`setup` checks the [pinned cua-driver download](src/driver/pin.ts) against its SHA-256 before
unpacking it and builds the app locally from that release and this repository. Driver telemetry
and update checks are off. There are no runtime npm dependencies. The daemon's environment excludes
your agent's API keys.
