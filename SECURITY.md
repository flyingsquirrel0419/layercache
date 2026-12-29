# Security policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 6.x | Yes |
| 5.x | Security fixes only |
| < 5.0.0 | No |

## Reporting a vulnerability

Report a vulnerability through a private [GitHub security advisory](https://github.com/flyingsquirrel0419/layercache/security/advisories/new). Do not open a public GitHub issue.

### What to include

- A clear description of the vulnerability
- Steps to reproduce or a proof of concept
- The affected version(s)
- What an attacker could do with it

### Response timeline

- We acknowledge your report within 48 hours.
- We send a first assessment within 5 business days.
- The time to a fix depends on severity. For critical issues, we aim for 7 days.

### Disclosure policy

- We ask for 90 days before public disclosure, so users can upgrade.
- We credit the people who report vulnerabilities, unless they want to stay anonymous.

## Security features

layercache has these protections:

- **CSPRNG-based TTL jitter.** TTL jitter uses `crypto.randomBytes` instead of `Math.random()`.
- **Input validation.** layercache validates cache keys, patterns, and tags before any operation.
- **Prototype pollution protection.** The JSON and MessagePack serializers remove dangerous keys when they read data.
- **Decompression limits.** RedisLayer enforces `decompressionMaxBytes` (default 64 MiB) to stop compression bombs.
- **Snapshot path hardening.** Snapshots must stay inside `snapshotBaseDir` by default. They write to a temp file, reject symlinked target parents, and then call `fs.rename`.
- **Key truncation.** Error messages truncate long keys to prevent log injection.
- **Bounded work queues.** By default, fetcher rate limiting and write coordination reject new work when their queues are full. Generation cleanup limits the keys it matches, and `DiskLayer.maxWriteQueueDepth` limits pending disk writes.
- **Circuit breaker isolation.** Per-key, shared, and explicit breaker buckets have separate namespaces, so they cannot collide by accident.
- **Redis CLI safeguards.** Full-cache invalidation and wildcard-only patterns require `--force`. The CLI masks Redis passwords in output and in nested connection errors. In production it rejects `redis://` URLs unless you pass `--allow-plaintext`. Scan commands have default limits.
- **HTTP private-cache safeguards.** Unless you provide a `keyResolver`, the Express and Hono middleware does not cache requests with sensitive query parameters. Examples are access tokens, API keys, OAuth client secrets and assertions, passwords, private keys, credentials, and session identifiers.
- **Structured cache-key separation.** Versioned keys reject forged native type tags, so a plain object cannot share a key with `Date`, `URL`, `RegExp`, `Map`, or `Set` values.
- **Stale-write fencing.** Each key has an epoch that only increases, and single and bulk writes share one order. A delayed write cannot restore an invalidated key, and a delayed cleanup cannot delete a newer value.
- **Playground message isolation.** User code in the playground cannot reach the function that sends trusted messages from the worker.
- **Disk payload protection.** With `encryptionKey` or `signingKey` set, DiskLayer rejects unprotected plaintext entries unless you enable `allowLegacyPlaintext` for a migration. `signingKey` detects changes but does not encrypt, so signed entries are still readable on disk.
- **Telemetry key redaction.** The OpenTelemetry plugin exports hashed cache keys by default. Raw keys are opt-in.
- **Signed invalidation messages.** With `signingSecret`, RedisInvalidationBus signs and verifies pub/sub messages with HMAC-SHA256. Without it, the bus logs a warning if you configured a logger.
- **Sharded Redis tag indexes.** RedisTagIndex uses 16 known-key shards by default, so writes do not all hit one set. A CLI command migrates older single-set data.
- **Stats endpoint protection.** The stats endpoint is protected by default. Public access is opt-in.

## Operational guidance

- Use `rediss://` for production Redis endpoints. Pass `--allow-plaintext` only on private networks you trust.
- Set `signingSecret` on every process that shares a Redis invalidation channel outside a fully isolated Redis deployment.
- Migrate legacy RedisTagIndex known-key sets with `layercache migrate-tag-index` before you rely on the v3 sharded layout.
- Use custom `keyResolver` functions for private HTTP responses, especially when identity or authorization data appears in query parameters.
- Make the process own `snapshotBaseDir` and the DiskLayer directories. Avoid parent directories that a group or everyone can write to.
- Treat `allowLegacyPlaintext` and `includeRawKeyAttributes` as temporary settings, or review them before you keep them.
