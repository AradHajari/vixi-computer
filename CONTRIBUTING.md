# Contributing

Report vulnerabilities [privately on GitHub](https://github.com/AradHajari/vixi-computer/security/advisories/new).
Keep details out of public issues and pull requests.

## Setup

Use Node 22.12+, 24 or 26+ (Vitest doesn't support 23 or 25).

- **macOS:** Apple's command line tools (`xcode-select --install`).
- **Windows:** Rust toolchain (`cargo`) for `native/platform/` (`vixi-helper.exe` and `vixi-overlay.exe`).
- **Linux:** Python 3 with `python3-gi`, `python3-gi-cairo`, `gir1.2-gtk-3.0`, and `gir1.2-atspi-2.0`.

```sh
npm ci
npm run build:all
node dist/cli.mjs setup   # Install the driver (and grant macOS permissions)
```

Skip `setup` for unit tests.

## Checks

<a name="automated"></a>

CI runs these desktop-free checks across macOS, Windows and Linux with Node 22 and 24.
Use `npm run format` to fix formatting.

```sh
npm run format:check
npm run typecheck
npm run build:all
npm test                  # 447 unit tests
```

On Windows, also run the Rust protocol tests in `native/platform/`:

```sh
cargo test --manifest-path native/platform/Cargo.toml
```

<a name="interactive-on-macos"></a>

For input, focus, native app or overlay changes, also run the interactive tests after building
and running `setup`. CI skips them. Mention any you couldn't run in your pull request.

```sh
npm run test:e2e          # 12 tests in real macOS apps
npm run test:overlay      # Border, Spaces and live pictures, with a real window
```

**These tests stop the running daemon and interrupt all its agents.** Use an idle Mac or VM.
They bring Finder and a test app forward, click and type in the test app and Calculator, then
quit Calculator.

## What a pull request needs

- Keep the change small and explain the problem. Include a failing regression test for bug fixes.
- Keep tool descriptions, schemas and server instructions short. They cost tokens every request.
  Measure with `npm run bench:schema -- <vm>` in a [benchmark VM](docs/COMPARISON.md#run-it-yourself).
- For policy, approvals, redaction, sockets or driver downloads, read [Security](SECURITY.md)
  and describe the risks.
- Update [Protocol](docs/PROTOCOL.md) in the same pull request as message changes.
- Match overlay appearance and motion in [Vixi for Chrome](https://github.com/AradHajari/vixi-chrome/blob/main/src/page/overlay.ts).
  Change both together.

## Where things are

[Architecture](docs/ARCHITECTURE.md) maps the server, native helpers, overlays and app bridges.
Look in `native/app` and `native/overlay` for macOS Swift, `native/platform` for Windows Rust
(`vixi-helper.exe` and `vixi-overlay.exe`), `native/linux` for Linux AT-SPI2 helper & GTK3/Cairo
overlay, `native/bridges` for cross-platform Krita & LibreOffice Calc bridges, `bench/` for VM
comparisons, and `scripts/` for builds and demo recording (`demo.mjs` and `demo-windows.mjs`).
