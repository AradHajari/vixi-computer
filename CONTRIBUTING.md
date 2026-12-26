# Contributing

Report vulnerabilities [privately on GitHub](https://github.com/AradHajari/vixi-computer/security/advisories/new).
Keep details out of public issues and pull requests.

## Setup

Use Node 22.12+, 24 or 26+ (Vitest doesn't support 23 or 25). On macOS, install Apple's command
line tools with `xcode-select --install`.

```sh
npm ci
npm run build:all
node dist/cli.mjs setup   # Install the driver and grant macOS permissions
```

Skip `setup` for unit tests.

## Checks

<a name="automated"></a>

CI runs these desktop-free checks on macOS and Linux with Node 22 and 24.
Use `npm run format` to fix formatting.

```sh
npm run format:check
npm run typecheck
npm run build:all
npm test                  # 388 unit tests
```

<a name="interactive-on-macos"></a>

For input, focus, native app or overlay changes, also run the interactive tests after building
and running `setup`. CI skips them. Mention any you couldn't run in your pull request.

```sh
npm run test:e2e          # 12 tests in real macOS apps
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

[Architecture](docs/ARCHITECTURE.md) maps the server and native app. Look in `native/overlay` for
window controls, `native/linux` for accessibility checks, `bench/` for macOS VM comparisons and
`scripts/` for builds and demo recording.
