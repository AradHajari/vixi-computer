# Security

Vixi Computer Use lets an AI agent read and operate the apps on your computer. This page says what it defends, how, and what
it can't defend.

## Reporting a vulnerability

Please report privately via **GitHub → Security → Report a vulnerability** on this repository, not in a public issue. Include
steps to reproduce and your version (`node dist/cli.mjs`). You will get an answer within a week.

## Threat model and defences

### 1. An agent that goes too far

An agent can be wrong, or be talked into something by text it reads on the screen.

- **Never available** ([`src/policy.ts`](src/policy.ts)): password managers (1Password, Bitwarden, Dashlane, Proton Pass,
  LastPass, KeePassXC, Passwords, Keychain Access), the system's own permission and authentication prompts, and Vixi and its
  host app. They are missing from `computer_list`, and every tool refuses them. An app is judged by the id the system gives it,
  not by what the agent calls it.
- **Apps you block yourself.** `~/.vixi-computer/blocked.json` lists them by id, with their names:
  `{ "com.apple.TextEdit": ["TextEdit"] }`. They are treated like those above from the next call on, and no full-screen picture is taken while one is on the screen.
- **Private files** ([`src/private.ts`](src/private.ts)). A window with one open is not read, used or shown: `.env` files, keys,
  keychains, exported passwords, recovery codes, and the settings of tools that have credentials in them. Vixi goes by the
  window's title, its document, the tab in front and the address of a page. No full-screen picture is taken while one is on
  the screen.
- **Always asks you, every time:** terminals, System Settings, Mail, Messages and banking apps; the clipboard; force-quitting;
  a picture of the full screen. "Always allow" does not apply to these. An approval is for one call, and is gone
  after five minutes if that never comes. Unanswered requests expire after five minutes too. `VIXI_COMPUTER_APPROVAL_MODE=ask` makes every app ask
  before its first use.
- **No typing into password fields** ([`src/passwords.ts`](src/passwords.ts)). Right before a step types, presses a shortcut or
  picks a menu item, Vixi asks macOS what has the keyboard. If it is a password field, the agent gets a `handoff` answer and
  nothing is sent, however the keyboard got there: a click, a Tab, or the page itself. If the app doesn't say, Vixi
  checks the accessible fields. On Linux the driver can label password fields as ordinary text boxes. A separate
  [AT-SPI check](native/linux/check-window.py) reads roles and states without requesting field contents. Vixi hands
  typing back to the user if it finds a password field, an ambiguous editable text field or an incomplete check.
- **A step can't leave the windows that were checked.** One call may work in several windows. Each of them, and each dialog
  that opens on the way, passes the same checks as the first. The agent chooses among 12 step tools with a fixed list of
  arguments each ([`src/tools.ts`](src/tools.ts)). Anything else, such as another process, the front, or a file to write to,
  is refused. What else the driver can do, such as running scripts, has no tool at all.
- **You can always stop it.** Stop and Take over on the window end the call at once and lift the pen. After Stop, further calls
  on that window are refused for two minutes, or until you dismiss it. After Take over, until you hand the window back, or for
  15 minutes. Quitting the app counts as a call on its windows. Cancelling in your MCP client ends the call you cancel; closing
  the client ends all of its work.
- **It works behind you.** An app that puts itself in front while an agent works in it is sent back, so that what you type does
  not end up in there. To tell your choice from the app's, Vixi watches for clicks, the Command and Control keys, and system
  switch shortcuts while an agent works. To spot a switch shortcut it checks each key's code, and keeps and records none.
- **A record.** Every action is a line in `~/.vixi-computer/audit.jsonl`: which session, app, window and steps, without the text
  that was typed.

### 2. Secrets on the screen

- Text from windows and from the clipboard goes through [`src/redact.ts`](src/redact.ts), which removes private keys, bearer
  and basic tokens, JWTs, common API keys and secret URL parameters.
- It is wrapped in `<screen_text untrusted="true">`, and a closing tag inside it is escaped. Every text from a window is
  quoted, with its line breaks written as `\n`, so that text on the screen can't pass for the tool's own words or for
  another button.
- The daemon starts with a short list of environment variables. The agent's API keys are not among them.
- On Linux, Vixi checks the user's graphical session through `loginctl`. A locked, inactive or unverifiable session
  blocks desktop access. This relies on the desktop reporting its lock state to logind. On Wayland, Vixi refuses
  full-screen pictures because the driver can only check XWayland windows. The Linux driver may report fields
  for every window of one process. Vixi refuses a process with multiple listed windows or an ambiguous tree.
  When the reported fields lack a window root, Vixi checks for a single AT-SPI window with a matching title.

### 3. Other programs and web pages on your computer

- **Files and sockets.** `~/.vixi-computer` is `0700` and must be a real directory of yours, not a link. The three sockets in
  it, the approvals and the log are yours alone too. The native app's socket also checks that the process at the other end is yours. Message
  sizes are limited. On Windows the daemon has a named pipe instead, with your user name in it. Another account on the same
  computer could take that name first.
- **The approval page** for MCP clients without elicitation listens on `127.0.0.1` only. It checks the `Host` header, uses
  one-time links with 192 random bits that expire after five minutes, refuses posts from other sites, escapes everything it
  shows and can't be framed. A client that supports elicitation is the better choice, because an agent that can also drive your
  browser could open that link.

### 4. What gets installed

- `setup` downloads one pinned cua-driver release and compares its SHA-256 with the one in
  [`src/driver/pin.ts`](src/driver/pin.ts) before unpacking it. The driver's telemetry and update check are off.
- The app that gets the permissions is built on your Mac from that release and this repository's source.
- There are no npm dependencies at run time.

## What it can't protect

- **The agent acts as you** in the apps you allow. What you can do there, it can do. Marking screen text as untrusted helps a
  model to ignore instructions in it, and guarantees nothing. For anything that can't be undone, keep your MCP client's own
  confirmations on.
- **Keyboard focus can change.** Vixi refuses input to a different window of the Mac app in front. Menu commands
  run only in the background. Other actions sometimes need the front. If a foreground action lasts over five seconds,
  the keyboard hold expires, buffered keys are discarded and new keys go to whichever window has focus.
- **A menu that opens can take a key.** When an agent opens a menu in a window behind yours, macOS may give your keyboard to that
  menu. Vixi notices within about 10 ms and sends your keys on to your app
  ([ARCHITECTURE.md](docs/ARCHITECTURE.md#4-your-keyboard-pointer-and-front-window-stay-yours)). One pressed in between goes to the
  menu, and so may what you type into a password field, as macOS shows nobody those keys. Like the ones Vixi holds back while it
  needs the front, your keys pass through it: it checks each for macOS's own shortcuts, and doesn't keep them or write them down.
- **Pictures are not redacted.** A secret that is visible in a window is visible in its screenshot.
- **Other tools have their own access.** A separate shell or file tool can read files independently of the checks here.
- **Each computer needs its own setup.** The optional `--device` check compares hostnames at startup. Two computers
  can have the same name. Use a trusted connection and check which computer is selected before approving an action.
- **A private file is recognised by its name.** Secrets in a file called `notes.txt`, or that a command prints in a terminal, are
  not.
- **Programs that run as you** are inside the fence. They can read your files, and they can talk to the sockets above, which
  means that they can use the Accessibility and Screen Recording permissions you gave to Vixi Computer Use, just as they could
  use those of any other automation tool on your Mac. If that matters to you, run `node dist/cli.mjs stop` when you are done; the
  daemon also ends by itself ten minutes after the last client disconnects.
- **Password fields are recognised by what the app says about them.** An app that draws its own password box without telling
  the accessibility system can't be recognised. The check is there for an agent that makes a mistake, and does not cover
  every way to move text around, such as dragging it or a context menu's Paste.
