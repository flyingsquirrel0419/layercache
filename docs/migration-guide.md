# Migration guide

Upgrade between layercache versions, or move from node-cache-manager, keyv, or cacheable.

> [Back to README](../README.md)

---

## Table of contents

- [Upgrading to 6.0](#upgrading-to-60)
- [Upgrading to 5.0](#upgrading-to-50)
- [Upgrading to 4.0](#upgrading-to-40)
- [Upgrading to 3.0](#upgrading-to-30)
- [From node-cache-manager](#from-node-cache-manager)
- [From keyv](#from-keyv)
- [From cacheable](#from-cacheable)
- [Operational migration tips](#operational-migration-tips)

---

## Upgrading to 6.0

- Distributed single-flight now defaults to a 3-second lease, a 5-second waiter timeout, and a 60-second maximum hold. If you set custom times, keep the waiter timeout longer than the initial lease. Increase the maximum hold only for fetches you know are slow. Redis must permit the coordinator’s Lua scripts to call `TIME`, `SET`, `GET`, `PEXPIRE`, and `DEL`. Older workers still use their own renewal behavior during a mixed-version rollout.
- Lease-protected fetch results now write through to remote layers, even when write-behind is configured. Measure miss latency before rolling this out to a remote cache. Ordinary writes without a lease keep using the configured strategy.
- Fetchers receive `context.signal`. Existing fetchers can ignore it, but passing it to the origin client stops work after timeout, disconnect or lease loss. If you construct a `CacheFetcherContext` in tests or adapters, supply an `AbortSignal`.
- For a sharded deployment, use a single `RedisLayer` backed by `ioredis.Cluster`. Keep a separate key prefix for data, and keep the shared `RedisTagIndex` on a standalone or Sentinel-backed client.
- `failureBackoff`, `evictOnError`, and conditional `expireByKey` are opt-in. Check that your backend supports selective deletion before you rely on it. A conditional expiry does not invalidate other processes’ in-memory copies.

## Upgrading to 5.0

If you are upgrading from 4.x or earlier, apply the 5.0 changes before rolling out 6.0. The [5.0 migration guide](https://layercache.flyingsquirrel.me/docs/migration#upgrading-to-50) shows how to:

- Provide an explicit `keyResolver` for tRPC and GraphQL that includes every input and request-context attribute affecting the response.
- Use an explicit `keyResolver` for authenticated Express and Hono responses that you intentionally cache.
- Configure `RedisInvalidationBus.requireSignature` if your deployment needs to reject unsigned invalidations.

## Upgrading to 4.0

Layercache 4.0 resolves [issue #90](https://github.com/flyingsquirrel0419/layercache/issues/90). A miss now returns `undefined`, and a stored `null` stays `null`.

### Miss and null semantics

- `get()`, `getOrSet()`, `mget()`, `wrap()`, and namespace reads return `undefined` on a miss or negative-cache hit.
- `getOrThrow()` throws only for `undefined`. It returns a cached `null`.
- Read-through fetchers cache `null` as a regular value by default. Set `cacheNullValues: false` only when your fetcher uses `null` to mean absence.
- `getEntry()` keeps its metadata contract: it returns `null` when no entry exists and exposes negative entries with `kind: 'empty'`.
- Custom `CacheLayer` implementations keep returning `null` from their low-level read methods. Only the public stack and namespace APIs changed.

Replace public miss checks such as `value === null` with `value === undefined`. If your application previously used `null` as a fetcher miss, opt out explicitly:

```ts
const user = await cache.get('user:missing', fetchUser, {
  cacheNullValues: false,
  negativeCache: true
})
```

Serializers retain their format-specific behavior: JSON omits `undefined` object properties and converts `undefined` array elements to `null`; MessagePack encodes `undefined` as nil and decodes it as `null`. Layercache does not store an `undefined` fetch result.

### Security and operational boundaries

Version 4.0 also adds these limits and checks:

- Automatically derived structured `wrap()` argument keys now use the `j2:` schema. Existing `j:` entries expire on their own and read as misses, so you do not need to migrate data. Plain objects with reserved native `$type` tags (`Date`, `URL`, `RegExp`, `Map`, or `Set`) now throw instead of colliding with native values. Use a `keyResolver` if your functions take such objects.
- `generationCleanup: true` now stops after discovering 10,000 unique old-generation keys in one cleanup run. Set `generationCleanup: { batchSize, maxMatches }` to choose a lower limit. `maxMatches: false` removes the limit. Use it only when something else limits the number of keys.
- Write-through, write-behind, single-key, and `mset()` writes share one set of ordering limits. The defaults allow 10,000 pending key-write units, 10,000 active keys, and 1,000 pending operations per key. Tune `writeCoordination` for known bursts and slow down when you get `CacheWriteSaturationError`, instead of retrying without a limit.

Wildcard-only CLI invalidation patterns now all require `--force`, including combinations of `*` and `?` such as `**` and `?*`.

---

## Upgrading to 3.0

Version 3.0 changes defaults for Redis and for HTTP cache keys.

### RedisTagIndex known-key shards

`RedisTagIndex` now defaults to 16 known-key shards. Existing deployments that used the older single-set layout at `<prefix>:keys` still work, but migrate before relying on the sharded layout in production:

```bash
npx layercache migrate-tag-index \
  --redis rediss://redis.example.com:6379 \
  --tag-index-prefix myapp:tag-index \
  --known-key-shards 16
```

Use `knownKeysShards: 1` only if you need the older layout during a staged rollout.

### Production Redis URLs in the CLI

CLI commands now reject plaintext `redis://` URLs when `NODE_ENV=production`, unless `--allow-plaintext` is passed:

```bash
NODE_ENV=production npx layercache stats --redis rediss://redis.example.com:6379
NODE_ENV=production npx layercache stats --redis redis://localhost:6379 --allow-plaintext
```

### Implicit HTTP cache keys

Express and Hono middleware now bypass implicit URL-only caching when common sensitive query parameters are present. This keeps secrets out of cache keys, and it stops different private responses from sharing one URL key with the secret removed. Provide a custom `keyResolver` when a query credential selects a private response.

The sensitive parameter names are `access_token`, `api_key`, `apikey`, `auth`, `authorization`, `client_assertion`, `client_assertion_type`, `client_secret`, `code`, `credentials`, `id_token`, `jwt`, `password`, `private_key`, `refresh_token`, `secret`, `session`, `sessionid`, `session_id`, and `token`. The same list is documented in the integration options.

### DiskLayer protected entries

When `DiskLayer` is configured with `encryptionKey` or `signingKey`, it now rejects older plaintext entries by default. To read them during a migration, set `allowLegacyPlaintext: true`, then remove it once the cache directory has been rewritten.

### OpenTelemetry key attributes

`createOpenTelemetryPlugin()` now exports `layercache.key_hash` by default. Pass `{ includeRawKeyAttributes: true }` only if your telemetry backend is allowed to receive raw cache keys.

### Generation persistence

Store the generation number when several instances share a cache:

```ts
import { CacheStack, RedisGenerationStore } from 'layercache'

const generations = new RedisGenerationStore({ client: redis })
const generation = await generations.getOrInitialize(1)
const cache = new CacheStack(layers, { generation })

const nextGeneration = await generations.bump()
cache.bumpGeneration(nextGeneration)
```

---

## From node-cache-manager

The examples use node-cache-manager 7. Version 5 creates caches with `caching()` and `multiCaching()`, and its `reset()` is now `clear()`.

### Basic setup

Before (node-cache-manager):

```ts
import { createCache } from 'cache-manager'
import KeyvRedis from '@keyv/redis'
import { CacheableMemory } from 'cacheable'
import { Keyv } from 'keyv'

const cache = createCache({
  stores: [
    new Keyv({ store: new CacheableMemory({ lruSize: 100 }), ttl: 60_000 }),
    new Keyv({ store: new KeyvRedis('redis://localhost:6379'), ttl: 300_000 })
  ]
})
```

After (layercache):

```ts
import { CacheStack, MemoryLayer, RedisLayer } from 'layercache'
import Redis from 'ioredis'

const cache = new CacheStack([
  new MemoryLayer({ ttl: 60_000, maxSize: 100 }),
  new RedisLayer({ client: new Redis(), ttl: 300_000 })
])
```

### API mapping

| node-cache-manager | layercache | Notes |
|---|---|---|
| `cache.wrap(key, fn)` | `cache.get(key, fn)` | Read-through fetch |
| `cache.set(key, val, ttl)` | `cache.set(key, val, { ttl })` | TTL in milliseconds |
| `cache.get(key)` | `cache.get(key)` | Same API |
| `cache.del(key)` | `cache.delete(key)` | Renamed |
| `cache.clear()` | `cache.clear()` | Same (`reset()` in version 5) |
| Per-store TTL | `ttl: { memory: 60_000, redis: 300_000 }` | Per-layer TTL map |
| - | `cache.invalidateByTag(tag)` | New: tag invalidation |
| - | `cache.wrap(prefix, fn)` | New: transparent function caching |

### Key differences

<a id="ttl-is-in-milliseconds"></a>

Both libraries use millisecond TTLs. This is not a migration difference.

- Every read fills L1 after an L2 hit. In node-cache-manager, `wrap()` does this but `get()` does not.
- Concurrent misses can share one fetch across instances if you add a `RedisSingleFlightCoordinator`.
- Tags replace your own lists of keys to delete together.

---

## From keyv

### Basic setup

Before (keyv):

```ts
import Keyv from 'keyv'
import KeyvRedis from '@keyv/redis'

const keyv = new Keyv({ store: new KeyvRedis('redis://localhost:6379') })

await keyv.set('user:123', user, 60000)
const user = await keyv.get('user:123')
```

After (layercache):

```ts
import { CacheStack, MemoryLayer, RedisLayer } from 'layercache'

const cache = new CacheStack([
  new MemoryLayer({ ttl: 60_000 }),
  new RedisLayer({ client: new Redis(), ttl: 300_000 })
])

await cache.set('user:123', user, { ttl: 60_000 })
const user = await cache.get('user:123')
```

### API mapping

| keyv | layercache | Notes |
|---|---|---|
| `keyv.set(key, val, ttl)` | `cache.set(key, val, { ttl })` | TTL in milliseconds |
| `keyv.get(key)` | `cache.get(key)` | Same |
| `keyv.delete(key)` | `cache.delete(key)` | Same |
| `keyv.clear()` | `cache.clear()` | Same |
| Namespace via constructor | `cache.namespace(prefix)` | Scoped views |
| - | `cache.get(key, fetcher)` | New: read-through fetch |
| - | `cache.wrap(prefix, fn)` | New: function caching |

### Key differences

- Multiple layers need no plugin. A read tries each layer in order and fills the ones that missed.
- Pass a fetcher to `get()` and the cache handles misses.
- `namespace()` returns a `CacheNamespace` with the methods that read, write, and invalidate keys. Methods for the whole cache, such as `getStats()` and `disconnect()`, exist only on the `CacheStack`.

---

## From cacheable

### Basic setup

Before (cacheable):

```ts
import { Cacheable } from 'cacheable'

const cache = new Cacheable({ ttl: '1h' })
await cache.set('key', value)
```

After (layercache):

```ts
import { CacheStack, MemoryLayer } from 'layercache'

const cache = new CacheStack([
  new MemoryLayer({ ttl: 3_600_000 })
])
await cache.set('key', value)
```

### Key differences

- TTLs are numbers in milliseconds. Convert strings such as `'1h'`.
- A stack can have any number of layers. cacheable has two, a primary and a secondary store.
- A Redis pub/sub bus removes stale copies from other instances. It replaces the `sync` option in cacheable.
- Concurrent misses can share one fetch across instances if you add a `RedisSingleFlightCoordinator`. cacheable shares it within one process.
- You can invalidate by tag, pattern, prefix, or generation.

---

## Operational migration tips

### Replace ad-hoc Redis key scans

Before:

```bash
redis-cli --scan --pattern "user:*" | xargs redis-cli del
```

After:

```bash
npx layercache keys --redis redis://localhost:6379 --pattern "user:*"
npx layercache invalidate --redis redis://localhost:6379 --pattern "user:*"
```

### Replace manual prefill scripts

Before:

```ts
// Custom warm-up script
for (const key of criticalKeys) {
  const val = await fetch(key)
  await redis.set(key, JSON.stringify(val), 'EX', 300)
}
```

After:

```ts
await cache.warm(
  criticalKeys.map(key => ({
    key,
    fetcher: () => fetchByKey(key),
    priority: 10
  })),
  { concurrency: 4, continueOnError: true }
)
```

### Replace custom stats endpoints

Before:

```ts
app.get('/stats', (req, res) => {
  res.json({ hits: myCounter.hits, misses: myCounter.misses })
})
```

After:

Use your application's authorization callback (`authorizeStatsRequest` from your own `./auth` module). It must deny requests without valid admin authorization, including when authorization is unconfigured. Without a callback, the handler denies requests by default (403).

```ts
import { createCacheStatsHandler } from 'layercache'
import { authorizeStatsRequest } from './auth'

app.get('/cache/stats', createCacheStatsHandler(cache, { authorize: authorizeStatsRequest }))
```

---

<a id="need-help"></a>

## Get help

If something does not work during migration, [open an issue](https://github.com/flyingsquirrel0419/layercache/issues) and describe your current setup.

> [Back to README](../README.md)
