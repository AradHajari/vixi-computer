# Contributing

Small pull requests that say what problem they solve are the easiest to review.

Found a security problem? Don't open an issue or a pull request. Report it
[privately on GitHub](https://github.com/AradHajari/vixi-computer/security/advisories/new). See
[SECURITY.md](SECURITY.md).

## Setup

You need Node.js 22 or newer (Vitest requires `^22.12.0 || ^24.0.0 || >=26.0.0`, so Node 23 and 25
aren't supported for running the test suite). On macOS you also need Apple's command line tools:
`xcode-select --install`.

```sh
npm ci
npm run build:all
node dist/cli.mjs setup   # once: gets the driver and asks for the macOS permissions
```

You can skip `setup` if you only run the unit tests.

## Checks

### Automated

CI runs these on macOS and Linux, with Node 22 and 24. They don't touch your desktop.

```sh
npm run format:check
npm run typecheck
npm run build:all
npm test                  # 388 unit tests
```

`npm run format` fixes the formatting.

### Interactive, on macOS

```sh
npm run test:e2e          # 12 tests in real apps
```

CI doesn't run these. They need a build, the macOS permissions from `setup`, and a desktop that
nobody is using. **Use a spare Mac or a VM if you can.** The tests:

- open a small test app and Calculator, click and type in them, and quit Calculator at the end
- bring Finder and the test app to the front
- stop the running Vixi daemon, which ends the work of any agent that uses it

Run them when you change input, focus, the native app or the overlay. If you can't, say so in the
pull request.

## What a pull request needs

- **Bug fixes** come with a test that fails without the fix.
- **Tool descriptions, schemas and server instructions** are sent to the model with every request,
  so keep them short. `npm run bench:schema -- <vm>` counts their tokens in a
  [benchmark VM](docs/COMPARISON.md#run-it-yourself).
- **Policy, approvals, redaction, sockets and the driver download** are security changes. Read
  [SECURITY.md](SECURITY.md) and describe what could go wrong.
- **Messages between the parts** are documented in [docs/PROTOCOL.md](docs/PROTOCOL.md). Update it
  in the same pull request.
- **The overlay** looks and moves like the one in
  [Vixi for Chrome](https://github.com/AradHajari/vixi-chrome/blob/main/src/page/overlay.ts). If you
  change one, change the other.

## Where things are

| Path             | What                                                                    |
| ---------------- | ----------------------------------------------------------------------- |
| `src/`           | MCP server, daemon, engine, policy, approvals, driver client            |
| `native/app`     | The macOS app that holds the permissions: pen, keys, focus, live checks |
| `native/overlay` | The outline, cursor and buttons on the agent's windows                  |
| `native/linux`   | The accessibility check for Linux                                       |
| `test/`          | Unit tests                                                              |
| `e2e/`           | Tests in real macOS apps                                                |
| `bench/`         | The comparison with other servers, in macOS VMs                         |
| `scripts/`       | Builds and the demo recorder                                            |

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how it fits together.
