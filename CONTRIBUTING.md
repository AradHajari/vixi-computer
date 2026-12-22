# Contributing

Small, focused pull requests with a clear problem statement are the easiest to review.

## Setup

```sh
npm ci
npm run build:all
```

To run the real macOS end-to-end tests (`npm run test:e2e`), install the pinned driver once with
`node dist/cli.mjs fetch-driver` and enable **Vixi Computer Use** in System Settings → Privacy &
Security → Accessibility and Screen & System Audio Recording.

## Before opening a pull request

```sh
npm run format:check
npm run typecheck
npm run build:all
npm test
npm run test:e2e          # on macOS with driver permissions granted
```

- Every bug fix comes with a test that fails without it.
- Model-facing text (tool descriptions, schemas, `SERVER_INSTRUCTIONS`) is part of the product:
  keep it tight and check its token cost with `npm run bench:schema`.
- Changes touching policy, consent, redaction, daemon IPC, overlay, or driver downloads are
  security-sensitive: explain the threat in the PR and read [SECURITY.md](SECURITY.md) first.
- Wire changes must update [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Layout

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the components fit together.

| Path                       | What                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------ |
| `src/`                     | MCP server, daemon, engine, policy, consent, leases, redaction, streaming, driver bridge   |
| `native/VixiOverlay.swift` | Native macOS Space-bound, z-ordered overlay (red border, cursor, Take control / Stop pill) |
| `test/`                    | Unit and security tests (Vitest)                                                           |
| `e2e/`                     | End-to-end tests driving real macOS apps through the built CLI and `cua-driver`            |
| `bench/`                   | Schema token, observation payload, and batched workflow benchmarks                         |
| `scripts/`                 | Build scripts and the uncut demo recorder (`scripts/demo.mjs`)                             |

## Reporting security issues

Privately, as described in [SECURITY.md](SECURITY.md).
