# How Vixi Computer Use works

Four small parts work together so any MCP coding agent can operate native desktop apps in the
background without taking your mouse or keyboard:

1. **An MCP server (`vixi-computer mcp`)** your agent starts over stdio. It exposes 8 annotated
   `computer_*` tools and validates arguments at the boundary.
2. **A local daemon (`vixi-computer serve`)** listening on a user-only (`0600`) Unix domain socket
   (or Windows named pipe). It owns leases, consent, policy, redaction, live window streams, and
   one shared connection to the OS driver.
3. **A pinned OS driver (`cua-driver`)** downloaded with SHA-256 verification. It reads native
   accessibility trees, captures per-window screenshots (ScreenCaptureKit on macOS), and sends
   background input events to a target window.
4. **A native macOS overlay (`vixi-overlay`)**, a standalone Swift helper that draws a red border,
   an animated cursor, and a **Take control / Stop** pill strictly on the target window, ordered
   relative to that window without activating or jumping Spaces.

```
 coding agent
     │  MCP over stdio (JSON-RPC 2.0)
     ▼
 cli.mjs mcp ── one per agent (lazy daemon connection, sanitized env)
     │  NDJSON over 0600 Unix socket (~/.vixi-computer/daemon.sock)
     ▼
 daemon (serve) ── one per user: leases, consent, policy, redaction, streams
     ├── cua-driver (stdio MCP, pinned SHA-256) ─▶ AX tree, ScreenCaptureKit, background input
     └── vixi-overlay (macOS Swift helper) ──────▶ z-ordered border, cursor, Take control / Stop
```

## One batched action, step by step

Suppose the agent calls `computer_act` with four clicks on Calculator and `look_after: true`.

1. **Boundary validation** ([`src/tools.ts`](../src/tools.ts), [`src/mcpServer.ts`](../src/mcpServer.ts)).
   Checks every field against the schema before anything leaves the stdio process: unknown step
   tools, non-finite coordinates, or batches over 25 steps stop here.
2. **Policy, consent, and lease** ([`src/policy.ts`](../src/policy.ts),
   [`src/consent.ts`](../src/consent.ts), [`src/leases.ts`](../src/leases.ts)).
   Refuses blocked apps (password managers, OS authentication dialogs, the host app itself). Checks
   per-app consent (and always asks for protected apps, clipboard, force-kill, and full-screen).
   Acquires an exclusive per-window write lease (`appId#windowId`) so two agents can drive two
   windows in parallel without colliding on one.
3. **Password-field and step-target guards** ([`src/policy.ts`](../src/policy.ts),
   [`src/engine.ts`](../src/engine.ts)).
   Typing requires a fresh observation (`<= 30 s` old) of that window. If any step targets a
   password/secure field — directly by `element_token`, via current focus, or after an earlier step
   in the same batch clicked a secure field — the engine refuses and returns `status: "handoff"`.
   Target-redirecting keys (`pid`, `window_id`, `app`, `delivery_mode`, `foreground_fallback`) are
   stripped from every individual step so a batch can never escape its leased window.
4. **Background execution without stealing focus** ([`src/engine.ts`](../src/engine.ts)).
   The overlay attaches cleanly without ever calling `bring_to_front`. The daemon forwards the
   sanitized batch to `cua-driver`'s `run_steps` in background mode. Your active window and keyboard
   focus stay untouched.
5. **Gated foreground fallback (only when an app requires it)** ([`src/leases.ts`](../src/leases.ts)).
   Some toolkits (such as Electron webviews or LibreOffice) drop background events and return
   `background_unavailable`. Only then does `ForegroundGate` serialize the burst per desktop, wait
   until the user has been idle for 1.5 s (`IOHIDSystem` `HIDIdleTime`), record the frontmost PID,
   run the burst, and restore the user's frontmost app in `finally`. If the user moves the mouse or
   types, the call fails with `user_active`.
6. **Redaction and result** ([`src/redact.ts`](../src/redact.ts), [`src/policy.ts`](../src/policy.ts)).
   The updated accessibility tree and optional compressed JPEG screenshot come back in the same
   round trip. Bearer tokens, JWTs, API keys, private keys, and secret query parameters are
   redacted, and screen text is wrapped in `<screen_text untrusted="true">` before reaching the
   model.

## The ideas that matter

### Never steal focus on initial use

Early versions called `bring_to_front` on the first write to a window so macOS would switch Spaces
before showing the overlay. That yanked the user's active window and keyboard away on the very
first click.

`vixi-computer` never calls `bring_to_front` unless the user clicks **Take control** or explicitly
calls `computer_app { action: "focus" }`. `vixi-overlay` uses `.normal`-level `NonActivatingPanel`
windows ordered directly above the target's `CGWindowID` (`order(.above, relativeTo: windowId)`),
pinned to the target's Space (no `.canJoinAllSpaces`, no `.moveToActiveSpace`). When the target
window is on another Space or minimized, the overlay orders out; when the target is behind your
active window on the same Space, the red frame stays sandwiched on the target window behind yours.

### Keeping context small

Raw desktop automation tools burn tens of thousands of tokens on tool schemas and full-resolution
Retina PNGs:

- **8 focused tools (1,590 tokens)** instead of raw `cua-driver`'s 63 tools (33,778 tokens).
- **1280 px JPEG (q=75) by default** (3–14× smaller than Retina PNG), with `screenshot: false`
  when accessibility suffices and `high_res: true` only when pixel precision matters.
- **Filtered and diff reads:** `query` trims the tree to matching controls plus ancestors, and
  `since: "latest"` returns only what changed since the last read.
- **Batched actions:** `computer_act` runs up to 25 steps plus `look_after: true` in one MCP round
  trip.

### Branded TCC identity without permission churn

On macOS, `fetch-driver` re-wraps `CuaDriver.app` as `Vixi Computer Use.app` (with `LSUIElement:
true` so LaunchServices never steals focus) and stamps its hash. `vixi-overlay` lives **outside**
that bundle so rebuilding the overlay never changes the bundle's ad-hoc code signature or resets
macOS Accessibility and Screen Recording permissions.

### Live window streaming with zero idle cost

`StreamHub` ([`src/stream.ts`](../src/stream.ts)) captures a window only while a UI client is
subscribed, hashes each frame (SHA-256) to drop identical frames, backs off up to 2 s when the
window is idle, snaps back to full speed on `bump()` right after an action, and enforces
in-flight acknowledgement backpressure (`MAX_IN_FLIGHT = 2`).

## Built with

| Component            | Stack                                                                        |
| -------------------- | ---------------------------------------------------------------------------- |
| MCP server & daemon  | TypeScript, Node.js 22+, zero runtime npm dependencies                       |
| Native OS driver     | [`cua-driver`](https://github.com/trycua/cua) 0.77.1 (MIT, SHA-256 verified) |
| macOS window overlay | Swift (`AppKit`, `QuartzCore`, `CoreGraphics`), compiled with `swiftc -O`    |
| Bundler & tests      | esbuild, Vitest (unit + real macOS E2E), Prettier                            |

## Where to start reading

| To understand                                         | Read                                                                                 |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| The 8 tools, annotations, and input validator         | [`src/tools.ts`](../src/tools.ts)                                                    |
| Core orchestration, leases, and background execution  | [`src/engine.ts`](../src/engine.ts)                                                  |
| Blocked/protected apps and password-field batch guard | [`src/policy.ts`](../src/policy.ts), [`src/redact.ts`](../src/redact.ts)             |
| Consent scopes, atomic grants, and audit log          | [`src/consent.ts`](../src/consent.ts), [`src/consentPage.ts`](../src/consentPage.ts) |
| Per-window leases and idle-gated foreground bursts    | [`src/leases.ts`](../src/leases.ts)                                                  |
| Continuous Bézier/polyline canvas strokes             | [`src/canvas.ts`](../src/canvas.ts)                                                  |
| Native macOS z-ordered overlay                        | [`native/VixiOverlay.swift`](../native/VixiOverlay.swift)                            |
