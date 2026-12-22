# Security

Vixi Computer Use lets an AI coding agent inspect and operate native desktop applications on your
computer. This document describes what it protects, against whom, and what it cannot protect.

## Reporting a vulnerability

Please report privately via **GitHub → Security → Report a vulnerability** on this repository. Do
not open a public issue. Include steps to reproduce and your version (`vixi-computer status`). You
will receive a response within a week.

## What it protects

**Your password managers, OS prompts, and control plane.**

- Password managers (1Password, Bitwarden, Dashlane, Proton Pass, KeePassXC, Apple Passwords,
  Keychain Access), OS authentication dialogs (`SecurityAgent`, `LocalAuthenticationUIAgent`,
  `CoreServicesUIAgent`, `UserNotificationCenter`, Windows `consent.exe`/`CredentialUIBroker.exe`,
  Linux polkit agents), and the host / driver / overlay apps themselves are permanently blocked.
  They are omitted from `computer_list` and refused by every tool.
- Password and secure text fields (`AXSecureTextField` / secure / password rows) can never be typed
  into by an agent. Typing requires a fresh observation (`<= 30 s`), and the engine blocks typing
  into a secure field directly by `element_token`, when a secure field is focused, or when an earlier
  step in the same `steps` batch clicked a secure field — returning `status: "handoff"` instead.

**High-risk apps and system actions.**

- Terminals (Terminal, iTerm2, Warp, Ghostty, Alacritty, Kitty, Windows Terminal, PowerShell,
  GNOME Terminal, Konsole), System Settings, Mail, Messages, and banking apps are classified as
  **protected** and require explicit per-action approval even when routine app approval is set to
  `auto`.
- System clipboard (`computer_clipboard`), force-quitting apps (`computer_app { action: "kill" }`),
  and full-screen capture (`computer_observe { full_screen: true }`) always require explicit
  single-use user approval — standing `always` grants never apply to them.
- Dangerous driver tools (`run_script`, `set_config`, `check_for_update`, `escalate_session`, and
  `install_*`) are denied at the allowlist boundary and can never be invoked by an agent.
- Step arguments in `computer_act` have target-redirecting keys (`app`, `window`, `pid`,
  `window_id`, `target`, `scope`, `delivery_mode`, `session`, `foreground_fallback`) stripped so a
  batch step can never escape its leased, consented window.

**Secrets in screen text, clipboard, and process environment.**

- Screen-sourced text and clipboard reads pass through `redactSecrets` (masking PEM private keys,
  Bearer/Basic auth tokens, JWTs, well-known API keys such as OpenAI/Anthropic/GitHub/AWS/Google/
  Slack/Stripe/npm, and secret-named URL parameters) and are wrapped in `<screen_text untrusted="true">`
  with case-insensitive closing-tag escaping.
- When `vixi-computer mcp` spawns the detached daemon, it strips the parent environment down to
  essential OS/locale/Vixi variables (`HOME`, `PATH`, `TMPDIR`, `LANG`, `LC_*`, `XDG_*`,
  `VIXI_COMPUTER_*`), so the agent's API keys and cloud tokens never enter the shared daemon.

**Local IPC, files, and consent fallback page.**

- The state directory (`~/.vixi-computer`) is verified not to be a symlink, owned by the current
  user, and locked to mode `0700`. The Unix domain socket (`daemon.sock`), lockfile, grants file
  (written atomically via temp file + rename), and append-only audit log (`audit.jsonl`) are mode
  `0600`.
- Socket and stdio JSON line buffers have strict upper size bounds to prevent memory exhaustion.
- The loopback consent fallback page (for MCP hosts without elicitation) binds `127.0.0.1` only,
  checks the `Host` header (blocking DNS rebinding), issues single-use 5-minute expiring 192-bit
  hex tokens bound strictly to one `requestId` (validated with `crypto.timingSafeEqual`), rejects
  cross-site POSTs (`Origin` / `Sec-Fetch-Site`), caps POST bodies at 16 KiB, HTML-escapes all
  fields, and sends `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options:
nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.
- Prefer MCP hosts that support native `elicitation/create` so approval never travels through a
  loopback URL visible to an agent that also controls a web browser.

**Supply-chain integrity.**

- `vixi-computer fetch-driver` downloads a pinned `cua-driver` release, verifies its SHA-256 hash
  against hardcoded checksums before touching disk, and inspects archive entries for path traversal
  (`..`) or absolute paths before extracting.

**User agency and physical focus.**

- Background execution never calls `bring_to_front` on initial use.
- If a toolkit forces a foreground burst (`background_unavailable`), `ForegroundGate` waits for
  1.5 s of user idle, restores the user's frontmost app in `finally`, and aborts (`user_active`) if
  the user moves or types.
- `notifications/cancelled` from the MCP client or pressing **Stop** / **Take control** on the
  overlay immediately cancels in-flight calls, lifts any held mouse button, and drops leases.

## What it does not protect

- **The agent acts as your user inside apps you allow.** Anything you can do in an allowed app, the
  agent can do. Content inside a window can attempt prompt injection; `<screen_text untrusted="true">`
  warns the model, but cannot make any model immune. Use `VIXI_COMPUTER_APPROVAL_MODE=ask` if you
  want every app to prompt before first use, and press **Stop** on the overlay at any time.
- **Screenshots show visible pixels.** Pattern-based redaction protects accessibility text and
  clipboard reads, not pixels rendered inside a screenshot. If a secret is displayed on screen in a
  window you let the agent observe with `screenshot: true`, the model can see the image.
- **Same-user malware.** Another process running as your OS user already has access to your user
  files and session; Vixi does not attempt to defend against malware running as your own user.
