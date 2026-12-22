# Contributing

Small pull requests with a clear problem statement are the easiest to review.

## Setup

```sh
npm ci
npm run build:all       # needs the Xcode Command Line Tools on macOS
node dist/cli.mjs setup # once: the driver and the macOS permissions
```

## Before you open a pull request

```sh
npm run format:check
npm run typecheck
npm test
npm run build:all
npm run test:e2e        # macOS: real apps, through the built server and the driver
```

`test:e2e` works in Calculator and in a small test app on your desktop, while it checks that your front window and pointer stay
where they are.

- A bug fix comes with a test that fails without it.
- Tool descriptions, schemas and server instructions are read by a model on every request. Keep them short, and look at
  `npm run bench:schema` before and after.
- Changes to policy, approvals, redaction, the sockets or the driver download are security changes. Read
  [SECURITY.md](SECURITY.md) and say in the pull request what could go wrong.
- A change to a message between the parts also changes [docs/PROTOCOL.md](docs/PROTOCOL.md).
- The overlay follows Vixi for Chrome's
  [`overlay.ts`](https://github.com/AradHajari/vixi-chrome/blob/main/src/page/overlay.ts). If you change its look or timing in
  one, change the other.

## Where things are

| Path             | What                                                                    |
| ---------------- | ----------------------------------------------------------------------- |
| `src/`           | MCP server, daemon, engine, policy, approvals, redaction, driver client |
| `native/overlay` | what is drawn on the agent's windows                                    |
| `native/app`     | the app that holds the macOS permissions, and its pen                   |
| `test/`          | unit tests                                                              |
| `e2e/`           | tests with real macOS apps                                              |
| `bench/`         | the comparison with other computer-use servers, which runs in macOS VMs |
| `scripts/`       | builds, and the recorder of the demo videos                             |

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how it all fits together.
