# Contributing to layercache

Bug fixes, documentation, performance work, new adapters, and issue reports are all welcome.

## Getting started

```bash
git clone https://github.com/flyingsquirrel0419/layercache
cd layercache
npm install
```

## Development workflow

1. Fork the repository and create a topic branch from `main`.
2. Make your change. Add tests and update the documentation where needed.
3. Run the local checks.
4. Open a PR that says what changed and why.

## Local checks

Run all checks before opening a PR:

```bash
npm run lint        # Biome linting & formatting
npm test            # Vitest test suite
npm run test:coverage # Vitest coverage report for PR coverage checks
npm run build:all   # ESM + CJS build
```

CI uploads coverage, and a failed upload does not block a PR. If you change
behavior, run `npm run test:coverage` and check that coverage does not drop.

If you change documentation, also check the docs app:

```bash
cd docs-web
npm run lint        # Type-check Rspress docs and playground code
npm run build       # Build the GitHub Pages docs output
```

Run tests in watch mode during development:

```bash
npm run test:watch
```

## Code standards

- **Formatting.** Use [Biome](https://biomejs.dev/) formatting and lint rules. Run `npm run lint:fix` to auto-fix.
- **Testing.** Add or update tests whenever behavior changes. We use [Vitest](https://vitest.dev/).
- **Coverage.** Write small regression tests for new branches, edge cases, and safety limits. Avoid broad snapshot assertions.
- **Scope.** Keep unrelated work in separate PRs.
- **Documentation.** Keep `README.md`, `docs/`, `docs-web/content/`, and `CHANGELOG.md` in sync with user-facing changes.
- **Release scope.** Update `package.json`, `package-lock.json`, `docs-web/package.json`, `docs-web/package-lock.json`, and `CHANGELOG.md` together when a PR changes the next release version.
- **Breaking changes.** Call out migration steps for runtime defaults, CLI behavior, cache-key semantics, Redis data layout, and framework middleware behavior.
- **Types.** Keep public and internal code fully typed.

## Project structure

```
src/
  index.ts              # Public API exports
  CacheStack.ts         # Core orchestrator
  CacheNamespace.ts     # Scoped cache views
  types.ts              # TypeScript interfaces
  layers/               # Cache backend implementations
  invalidation/         # Tag/pattern invalidation
  stampede/             # In-process stampede prevention
  singleflight/         # Distributed single-flight
  internal/             # Internal utilities
  serialization/        # JSON, MessagePack serializers
  integrations/         # Express, Fastify, Hono, etc.
  metrics/              # Prometheus exporter
  http/                 # Stats HTTP handler
tests/                  # Mirror of src/ structure
examples/               # Ready-to-run example projects
benchmarks/             # Performance benchmarks
docs/                   # Documentation
docs-web/               # Rspress documentation site and browser playground
.github/workflows/      # Validation, release, and GitHub Pages deployment
```

## What to contribute

- Bug fixes, with a regression test
- Documentation fixes and missing examples
- Benchmarks and performance improvements
- Cache layers for other backends, such as SQLite, DynamoDB, or Cloudflare KV
- Middleware for frameworks that layercache does not support yet
- Tests for edge cases

## Reporting issues

In a bug report, include:

- A clear description of the problem
- Reproduction steps or a minimal example
- Expected vs. actual results
- Node.js version, layercache version, and relevant runtime details
- If applicable, the cache layer configuration you’re using

## Suggesting features

In a feature request, include:

- The problem you want to solve
- A proposed API or behavior, even a rough one
- Alternatives you considered

## Community

Everyone who takes part in this project must follow the [Code of Conduct](./CODE_OF_CONDUCT.md).



### Redis Cluster integration test

With Redis 7’s `redis-server` and `redis-cli` on your PATH, run
`sh tests/cluster/start.sh` in one terminal. It starts a disposable loopback
cluster (three primaries and three replicas) on ports 17300 to 17305. Once the
fixture is ready, run the following from another terminal:

```sh
REDIS_CLUSTER_NODES=127.0.0.1:17300 REDIS_CLUSTER_TEST_TOPOLOGY=1 npm run test:cluster
```

Only enable the slot-movement and failover tests against this disposable fixture. Stop the fixture
with Ctrl+C after testing. Set `REDIS_CLUSTER_BASE_PORT` before startup and adjust
the test address if the default ports are unavailable. This suite is separate from
the unit suite and single-node Redis integration suite.
