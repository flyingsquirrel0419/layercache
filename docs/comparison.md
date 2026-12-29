# Comparison guide

How layercache compares to node-cache-manager, keyv, cacheable, and BentoCache.

> [Back to README](../README.md)

---

## Overview

| Capability | layercache | BentoCache | node-cache-manager | keyv | cacheable |
|---|:---:|:---:|:---:|:---:|:---:|
| Multi-layer with auto backfill | **Yes** | Partial | Partial | Plugin | Partial |
| Stampede prevention | **Yes** | Partial | Partial | -- | Partial |
| Distributed single-flight | **Yes** | -- | -- | -- | -- |
| Tag invalidation | **Yes** | Yes | -- | -- | Yes |
| Distributed tags | **Yes** | Yes | -- | -- | Yes |
| Cross-server L1 flush | **Yes** | Yes | -- | -- | Yes |
| Stale-while-revalidate | **Yes** | Yes | -- | -- | -- |
| Circuit breaker | **Yes** | Yes | -- | -- | -- |
| Graceful degradation | **Yes** | Yes | -- | -- | -- |
| Sliding / adaptive TTL | **Yes** | -- | -- | -- | -- |
| Cache warming | **Yes** | -- | -- | -- | -- |
| Persistence / snapshots | **Yes** | -- | -- | -- | -- |
| Compression | **Yes** | -- | -- | -- | Yes |
| Admin CLI | **Yes** | -- | -- | -- | -- |
| TypeScript-first | **Yes** | Yes | Partial | Yes | Yes |
| Wrap / decorator API | **Yes** | Partial | Yes | -- | Yes |
| Namespaces | **Yes** | Yes | -- | Yes | Yes |
| Event hooks | **Yes** | Yes | Yes | Yes | Yes |
| Custom layers | **Yes** | Yes | Partial | -- | -- |

Partial stampede prevention means that concurrent requests share a fetch within one process, but not across instances. This page compares BentoCache 1.6, node-cache-manager 7, and cacheable 2.6.

---

## layercache vs. node-cache-manager

node-cache-manager is a multi-store cache with a `wrap()` API and basic layered caching.

What layercache adds:

- **Backfill on every read.** When L2 has the value and L1 does not, layercache fills L1. node-cache-manager does this in `wrap()`, but not in `get()`.
- **Distributed single-flight.** Concurrent misses for a key can share one fetch across instances. In node-cache-manager, `wrap()` shares it within one process.
- **Tag invalidation.** Invalidate groups of related keys by tag. node-cache-manager only supports key-by-key deletion.
- **Distributed consistency.** A Redis pub/sub bus and a shared tag index keep several instances in sync.
- **Stale serving.** Supports stale-while-revalidate and stale-if-error. node-cache-manager can refresh a value in the background before it expires, but does not serve it after that.
- **Monitoring.** Has health checks, metrics, a Prometheus exporter, OpenTelemetry support, and an admin CLI.
- **Failure handling.** Has circuit breakers, graceful degradation, and fetcher rate limiting.

node-cache-manager may be enough for:
- Single-instance apps that only need get, set, and wrap
- Projects that already use it and need none of the features above

---

## layercache vs. keyv

keyv is a key-value store with adapters for many backends.

What layercache adds:

- **Multiple layers.** layercache reads through each layer and fills the ones that missed. In keyv, tiered storage is a plugin.
- **Stampede prevention.** keyv has no built-in deduplication for concurrent requests.
- **Invalidation.** layercache invalidates by tag, pattern, prefix, or generation. keyv deletes key by key.
- **Stale serving.** keyv has no stale-while-revalidate or stale-if-error.
- **Operations.** keyv has no cache warming, circuit breakers, health checks, or metrics.

keyv may be enough for:
- Key-value storage without layers
- Projects that need SQLite, PostgreSQL, or MongoDB as a backend

---

## layercache vs. cacheable

cacheable is a two-layer cache built on keyv, with tags, hooks, and pub/sub sync between instances.

What layercache adds:

- **More than two layers.** cacheable has a primary and a secondary store. layercache reads through any number of layers and fills the ones that missed.
- **Distributed single-flight.** Concurrent misses for a key can share one fetch across instances. In cacheable, `getOrSet()` and `wrap()` share it within one process.
- **Failure handling.** Has circuit breakers, graceful degradation, and fetcher rate limiting.
- **Monitoring.** Has an admin CLI, a Prometheus exporter, OpenTelemetry support, and stats endpoints.
- **Freshness.** Supports stale-while-revalidate, refresh-ahead, sliding TTL, and adaptive TTL.

cacheable may be enough for:
- Two-layer caching with tag invalidation
- Projects that already use it and do not need stale serving or single-flight across instances

---

## layercache vs. BentoCache

[BentoCache](https://bentocache.dev) (v1.6.1) is a TypeScript caching library with two tiers, a local L1 and a remote L2. It has many drivers and an official AdonisJS package. Of the libraries here, it is the closest to layercache.

<a id="where-bentocache-shines"></a>

### What BentoCache adds

- **More drivers.** Supports Redis, memory, the file system, DynamoDB, and SQL databases (SQLite, MySQL, PostgreSQL, and MSSQL) through Knex, Kysely, and Orchid. That is more backends than layercache.
- **AdonisJS.** Has an official `@adonisjs/cache` package.
- **TTL strings.** Accepts strings such as `'2.5h'`, `'10m'`, and `'30s'` for every TTL.
- **Factory context API.** `ctx.skip()`, `ctx.fail()`, `ctx.gracedEntry`, `ctx.setOptions()` let the factory control how its result is cached.
- **Grace backoff.** When the factory fails during the grace window, BentoCache extends the TTL by a backoff time, so it does not call the failing upstream again at once.
- **Soft and hard timeouts.** After a soft timeout, it returns stale data while the factory keeps running. A hard timeout throws an error.
- **Plugins.** A plugin implements `register(bentocache)` and gets the full instance, so it can listen to events or attach metrics.
- **Binary bus encoding.** Bus messages use a binary format, which takes less bandwidth than JSON.
- **Grafana dashboard.** Includes a Grafana dashboard for its Prometheus metrics.
- **Driver tests.** Includes `bentocache/test_suite` to test custom drivers.

<a id="where-layercache-goes-further"></a>

### What layercache adds

- **More than two layers.** layercache supports any number of layers. BentoCache has two tiers, L1 and L2.
- **Distributed single-flight.** A Redis lock lets one instance fetch while the others wait. BentoCache deduplicates in memory only, so N instances can make up to N concurrent factory calls for the same key.
- **Shared tag index.** `RedisTagIndex` records in Redis which keys have a tag, and invalidation deletes those keys. BentoCache stores the time a tag was invalidated and ignores older entries when it reads them, so it cannot list the keys for a tag.
- **Pattern invalidation.** Matches keys with globs such as `user:*`. BentoCache does not have this.
- **Generations.** Increasing one number invalidates a whole namespace without a key scan.
- **Sliding TTL.** Resets the expiry on every read.
- **Adaptive TTL.** Raises the TTL of hot keys up to a limit you set.
- **TTL per layer.** Each layer can have its own TTL. BentoCache uses one TTL for both tiers.
- **Refresh-ahead.** Refreshes values before they expire.
- **TTL policies.** Values can expire at calendar times, such as `until-midnight` or `next-hour`, or by your own rule.
- **Cache warming.** Fills the cache at startup in priority order and reports progress.
- **Snapshots.** Exports and imports the cache state.
- **Compression.** RedisLayer compresses values above a size you set with gzip or brotli.
- **MessagePack.** Includes a MessagePack serializer as an alternative to JSON.
- **Admin CLI.** `npx layercache stats|keys|invalidate|inspect` reads and invalidates a cache from the terminal.
- **Health checks.** Pings each layer and measures its latency.
- **Latency per layer.** Records the average, maximum, and sample count with Welford’s algorithm.
- **HTTP stats endpoint.** Serves statistics as JSON.
- **Framework middleware.** Covers Express, Fastify, Hono, tRPC, GraphQL, and Next.js.
- **Write-behind.** Batches writes to non-local layers at an interval you set.
- **Fetcher rate limiting.** Limits fetches with a token bucket, globally, per key, or per fetcher.
- **Negative caching.** Caches misses with a short TTL.

<a id="when-bentocache-might-be-enough"></a>

### When BentoCache may be enough

- AdonisJS projects
- Apps that need DynamoDB or a SQL database as a backend
- Teams that want TTL strings and the factory context API
- Two-tier caching with memory and Redis

---

## Migration

To switch, follow the [migration guide](./migration-guide.md).

> [Back to README](../README.md)
