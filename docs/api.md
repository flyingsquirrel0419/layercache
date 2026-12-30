# API reference

Every layercache method, option, and event.

> [Back to README](../README.md)

---

## Table of contents

- [CacheStack](#cachestack)
  - [Constructor](#constructor)
  - [Read operations](#read-operations)
  - [Write operations](#write-operations)
  - [Invalidation](#invalidation)
  - [Wrapping & namespaces](#wrapping--namespaces)
  - [Warming & persistence](#warming--persistence)
  - [Observability](#observability)
  - [Generation management](#generation-management)
  - [Lifecycle](#lifecycle)
- [Cache layers](#cache-layers)
  - [MemoryLayer](#memorylayer)
  - [RedisLayer](#redislayer)
  - [DiskLayer](#disklayer)
  - [MemcachedLayer](#memcachedlayer)
  - [Custom layers](#custom-layers)
- [Options reference](#options-reference)
  - [CacheStackOptions](#cachestackoptions)
  - [Per-operation options](#per-operation-options)
- [Invalidation strategies](#invalidation-strategies)
- [Freshness strategies](#freshness-strategies)
- [Resilience](#resilience)
- [Compression & serialization](#compression--serialization)
- [Distributed features](#distributed-features)
- [Event hooks](#event-hooks)
- [Framework integrations](#framework-integrations)
- [Admin CLI](#admin-cli)

---

## CacheStack

The main class. It reads from, writes to, and invalidates every layer in the stack.

### Constructor

```ts
import { CacheStack, MemoryLayer, RedisLayer } from 'layercache'

const cache = new CacheStack(layers, options?)
```

Parameters:
- `layers` - `CacheLayer[]`: Array of cache layers, ordered from fastest (L1) to slowest (Ln)
- `options` - `CacheStackOptions`: Optional configuration (see [CacheStackOptions](#cachestackoptions))

---

### Read operations

#### `cache.get<T>(key, fetcher?, options?): Promise<T | undefined>`

Reads each layer in order. If a lower layer has the value, `get()` copies it to the layers above. If no layer has it, `get()` runs the fetcher if you passed one.

```ts
// Without fetcher - returns undefined on miss
const user = await cache.get<User>('user:123')

// With fetcher - runs once on miss, fills all layers
const user = await cache.get<User>('user:123', () => db.findUser(123))

// With full options
const user = await cache.get<User>('user:123', () => db.findUser(123), {
  ttl: { memory: 30_000, redis: 600_000 },
  tags: ['user', 'user:123'],
  negativeCache: true,
  negativeTtl: 15_000,
  staleWhileRevalidate: 30_000,
  staleIfError: 300_000,
  ttlJitter: 5_000
})
```

**Cancelling read-through fetches.** Every fetcher receives a shared
`AbortSignal` in its context. Pass it to your upstream client to stop work
when the cache abandons a timed-out fetch or disconnects.

```ts
await cache.get('user:42', async ({ signal }) => {
  const response = await fetch('https://example.com/users/42', { signal })
  if (!response.ok) throw new Error(`Origin returned ${response.status}`)
  return response.json()
}, { ttl: 60_000 })
```

For a locally deduplicated fetch, `stampedeEntryTimeoutMs` bounds each
caller’s wait. After the first timeout, new callers no longer join that
fetch and can try again. Existing callers keep their own deadlines, and the
guard only aborts the old fetch once no callers are still waiting.

A refresh started in the background uses `backgroundRefreshTimeoutMs`.
If it times out while a foreground request still needs the same fetch, only
the background refresh stops waiting. If no other caller is waiting, the
refresh may abort the fetch, and new callers won’t join the aborted work.
`RedisSingleFlightCoordinator` also cancels when it can no longer guarantee
its lock is valid. Custom coordinators can pass a lease-loss signal to their
worker to opt into this behavior.

Cancellation is cooperative. A fetcher that ignores the signal can still
finish, but its result is not cached after cancellation.

#### `cache.getOrThrow<T>(key, fetcher?, options?): Promise<T>`

Like `get()`, but throws `CacheMissError` instead of returning `undefined`. A stored `null` is a hit, so it returns `null`.

```ts
import { CacheMissError } from 'layercache'

try {
  const config = await cache.getOrThrow<Config>('app:config')
} catch (err) {
  if (err instanceof CacheMissError) {
    console.error(`Missing key: ${err.key}`)
  }
}
```

#### `cache.mget<T>(entries): Promise<Array<T | undefined>>`

Reads several keys at once. When no entry needs a fetcher or options, it uses each layer’s `getMany()`.

```ts
const [user1, user2] = await cache.mget([
  { key: 'user:1', fetch: () => db.findUser(1) },
  { key: 'user:2', fetch: () => db.findUser(2) },
])
```

#### `cache.has(key): Promise<boolean>`

Returns whether any layer has the key.

#### `cache.ttl(key): Promise<number | null>`

Returns the remaining TTL in milliseconds from the first layer that has the key. Returns `null` if the key doesn’t exist.

#### `cache.inspect(key): Promise<CacheInspectResult | null>`

Returns metadata about a key, for debugging.

```ts
const info = await cache.inspect('user:123')
// {
//   key: 'user:123',
//   foundInLayers: ['memory', 'redis'],
//   freshTtlMs: 45,
//   staleTtlMs: 75,
//   errorTtlMs: 345,
//   isStale: false,
//   tags: ['user', 'user:123']
// }
```

#### `cache.getEntry<T>(key): Promise<CacheEntryResult<T> | null>`

Reads a key and returns entry metadata instead of only the value. Use this when
`null` is a valid cached value and you need to distinguish stored nulls,
negative-cache entries, stale entries, and misses.

```ts
await cache.set('user:deleted', null)

const entry = await cache.getEntry('user:deleted')
// {
//   key: 'user:deleted',
//   value: null,
//   kind: 'value',
//   state: 'fresh',
//   layer: 'memory'
// }

const miss = await cache.getEntry('user:missing')
// null
```

`cache.set()` stores `null` values directly. In v4, read-through fetchers also
store `null` as a regular value by default, so misses and negative-cache entries
remain distinguishable as `undefined`. Set `cacheNullValues: false` only when a
fetcher uses `null` to mean absence.

```ts
await cache.get('user:deleted', async () => null)
```

---

### Write operations

#### `cache.set<T>(key, value, options?): Promise<void>`

Writes to all layers simultaneously.

```ts
await cache.set('user:123', user, {
  ttl: { memory: 60_000, redis: 600_000 },
  tags: ['user', 'user:123'],
  staleWhileRevalidate: { redis: 30_000 },
  staleIfError: { redis: 120_000 },
  ttlJitter: { redis: 5_000 }
})

// Uniform TTL across all layers
await cache.set('user:123', user, { ttl: 120_000, tags: ['user'] })
```

#### `cache.mset<T>(entries): Promise<void>`

Writes multiple cache entries. By default the cache uses each layer’s bulk-write path when available.

With `RedisTagIndex.atomicValueWrites: true`, entries are written in input order, including duplicate keys. Each entry commits separately. For example, if the second of three entries fails, the first can remain stored and the third is not attempted:

| Setting | Result |
|---|---|
| Graceful degradation off | The promise rejects with the write error. Earlier confirmed entries are not rolled back. |
| Graceful degradation on | The promise can resolve after a partial batch. Use the cache error event or metrics to detect degradation; resolution does not prove that every entry was stored. |

Only writes acknowledged by Redis and still current emit a `set` event, increment the successful-write count, or broadcast write invalidation. A timed-out Redis command can still commit later, with its tags, without a success notification from the original call.

#### `cache.delete(key, options?): Promise<void>`

Deletes one exact key from all layers. Pass `{ resetFailureBackoff: true }` to clear its shared cooldown and invalidate older fetch attempts.

#### `cache.mdelete(keys): Promise<void>`

Deletes several exact keys.

#### `cache.clear(): Promise<void>`

Deletes all keys from all layers.

---

### Invalidation

#### `cache.invalidateByKey(key, options?): Promise<void>`

Alias for `cache.delete(key, options)`. Accepts the same `CacheDeleteOptions` for one exact key.

```ts
await cache.invalidateByKey('user:123') // deletes only user:123
```

#### `cache.invalidateByKeys(keys): Promise<void>`

Alias for `cache.mdelete(keys)`. Deletes only the exact keys provided.

```ts
await cache.invalidateByKeys(['user:123', 'user:123:posts'])
```

#### `cache.invalidateByTag(tag): Promise<void>`

Deletes every key stored with this tag across all layers.

```ts
await cache.set('user:123',       user,  { tags: ['user:123'] })
await cache.set('user:123:posts', posts, { tags: ['user:123'] })

await cache.invalidateByTag('user:123') // both keys gone
```

#### `cache.invalidateByTags(tags, mode?): Promise<void>`

Delete keys matching any or all of a set of tags.

```ts
await cache.invalidateByTags(['tenant:a', 'users'], 'all') // keys tagged with both
await cache.invalidateByTags(['users', 'posts'], 'any')    // keys tagged with either
```

#### `cache.invalidateByPattern(pattern): Promise<void>`

Deletes keys that match a glob. Patterns must be non-empty, at most 1024 characters, and free of control characters.

```ts
await cache.invalidateByPattern('user:*')
```

#### `cache.invalidateByPrefix(prefix): Promise<void>`

Deletes every key that starts with the prefix. For hierarchical keys, use this instead of a glob.

```ts
await cache.invalidateByPrefix('user:123:') // deletes user:123:profile, user:123:posts, ...
```

#### `cache.expireByKey(key): Promise<void>`

Marks one exact key as no longer fresh while keeping the cached value available for stale-while-revalidate / stale-if-error windows.

```ts
await cache.expireByKey('user:123') // expires only user:123
```

#### `cache.expireByKey<T>(key, { when, hard }): Promise<boolean>`

Checks the current value in each supported layer, then expires that copy only if
it still matches what was checked. Returns `true` if at least one copy changed.
Use `hard: true` to delete a matching copy instead of retaining its stale windows.

```ts
await cache.expireByKey<{ items: { id: string }[] }>('list:home', {
  when: (value) => value.items.some((item) => item.id === changedId),
  hard: true
})
```

Keep `when` side-effect-free: it can be called once per supported layer, and
won’t be called for negative-cache markers. A soft expiry doesn’t extend the
existing stale or storage deadlines. The operation is atomic per layer, not
across the stack. Memory and Redis (6+) support this operation; other layers are
skipped unless they implement `mutateEntryIfUnchanged`. Redis matches the exact
stored bytes, so a replacement with identical bytes is treated as equal.

This overload doesn’t publish unconditional invalidation messages: another
process’s local copies may differ and cannot safely be expired by key alone.
Use the existing unconditional APIs when every copy must be invalidated.

#### `cache.expireByKeys(keys): Promise<void>`

Expires only the exact keys provided without deleting their stored values.

```ts
await cache.expireByKeys(['user:123', 'user:123:posts'])
```

#### `cache.expireByTag(tag): Promise<void>`

Marks every key stored with this tag as no longer fresh while keeping the cached value available for stale-while-revalidate / stale-if-error windows.

```ts
await cache.set('user:123', user, {
  ttl: 60_000,
  staleWhileRevalidate: 30_000,
  tags: ['user:123']
})

await cache.expireByTag('user:123') // value remains, next read can serve stale and refresh
```

#### `cache.expireByTags(tags, mode?): Promise<void>`

Expire keys matching any or all of a set of tags without deleting the stored values.

```ts
await cache.expireByTags(['tenant:a', 'users'], 'all')
await cache.expireByTags(['users', 'posts'], 'any')
```

#### `cache.expireByPattern(pattern): Promise<void>`

Expires keys that match a glob. Entries that layercache wrote keep their stale windows. Raw values without layercache metadata do not change.

```ts
await cache.expireByPattern('user:*')
```

#### `cache.expireByPrefix(prefix): Promise<void>`

Expires every key that starts with the prefix. For hierarchical keys, use this instead of a glob.

```ts
await cache.expireByPrefix('user:123:')
```

---

### Wrapping & namespaces

#### `cache.wrap(prefix, fetcher, options?)`

Returns a cached version of an async function. The key comes from the function arguments unless you pass a `keyResolver`.

Structured arguments use the versioned `j2:` key schema. Plain objects cannot use reserved native `$type` tags (`Date`, `URL`, `RegExp`, `Map`, or `Set`); provide a `keyResolver` if your objects use one of those tags.

```ts
const getUser = cache.wrap('user', (id: number) => db.findUser(id))
const user = await getUser(123) // key -> "user:123"

// Custom key resolver
const getUser = cache.wrap(
  'user',
  (id: number) => db.findUser(id),
  { keyResolver: (id) => String(id), ttl: 300_000 }
)
```

#### `cache.namespace(prefix): CacheNamespace`

Returns a view of the cache with the methods that read, write, and invalidate keys. Its `clear()` deletes only `prefix:*` keys.

```ts
const users = cache.namespace('users')
const posts = cache.namespace('posts')

await users.set('123', userData)    // stored as "users:123"
await users.clear()                 // only deletes "users:*"

// Nested namespaces
const tenant = cache.namespace('tenant:abc')
const tenantPosts = tenant.namespace('posts')
await tenantPosts.set('1', data)   // stored as "tenant:abc:posts:1"
```

Namespace prefixes must be non-empty, at most 256 characters, and free of control characters.

---

### Warming & persistence

#### `cache.warm(entries, options?)`

Fills the layers at startup. Higher `priority` values run first.

```ts
await cache.warm(
  [
    { key: 'config',  fetcher: () => db.getConfig(),  priority: 10 },
    { key: 'user:1',  fetcher: () => db.findUser(1),  priority: 5 },
    { key: 'user:2',  fetcher: () => db.findUser(2),  priority: 5 },
  ],
  { concurrency: 4, continueOnError: true }
)
```

#### `cache.exportState() / cache.importState(snapshot)`

Copies the cache state through memory.

```ts
const snapshot = await cache.exportState()
await anotherCache.importState(snapshot)
```

#### `cache.persistToFile(path) / cache.restoreFromFile(path)`

Saves the cache state to a file and restores it. The path must be inside `process.cwd()` unless you change `snapshotBaseDir`.

```ts
await cache.persistToFile('./cache-snapshot.json')
await cache.restoreFromFile('./cache-snapshot.json')
```

Make the process own `snapshotBaseDir`, and avoid parent directories that a group or everyone can write to. Snapshot writes validate the path and reject symlinked target parents, but that does not make a shared writable directory safe.

---

### Observability

#### `cache.getMetrics(): CacheMetricsSnapshot`

```ts
const { hits, misses, fetches, staleHits, refreshes, writeFailures } = cache.getMetrics()
```

#### `cache.getStats(): CacheStatsSnapshot`

Returns metrics, per-layer degradation state, and background refresh count.

```ts
const { metrics, layers, backgroundRefreshes } = cache.getStats()
// layers: [{ name, isLocal, degradedUntil }]
```

#### `cache.captureMetrics(operation)`

Runs an async operation and returns only the metrics emitted while that
operation was active. Namespaces use it internally, so overlapping
namespace operations do not wait for a global metrics lock.

```ts
const { result, metrics } = await cache.captureMetrics(async () => {
  return cache.get('user:123', fetchUser)
})
```

If the operation rejects, the error gets a `metrics` property with the
captured `CacheMetricsSnapshot`.

```ts
try {
  await cache.captureMetrics(async () => cache.get('user:123', fetchUser))
} catch (error) {
  const metrics = (error as { metrics?: CacheMetricsSnapshot }).metrics
  throw error
}
```

#### `cache.getHitRate()`

Returns the hit rate overall and for each layer.

#### `cache.healthCheck(): Promise<CacheHealthCheckResult[]>`

```ts
const health = await cache.healthCheck()
// [{ layer: 'memory', healthy: true, latencyMs: 0.03 }, ...]
```

#### `cache.resetMetrics(): void`

Resets all counters to zero.

---

### Generation management

Adds a generation number to every key. Change the number to invalidate everything without a scan.

```ts
const cache = new CacheStack([...], { generation: 1 })

await cache.set('user:123', user)
cache.bumpGeneration() // now reads use v2:user:123

// Optional: auto-cleanup old generation keys
const cache = new CacheStack([...], {
  generation: 1,
  generationCleanup: { batchSize: 500, maxMatches: 10_000 }
})
```

Cleanup keeps the keys it has found in memory while it scans the layers, so `maxMatches` defaults to 10,000 unique keys per run. Past the limit, the cleanup stops and emits a `generation-cleanup-error` warning. Set `maxMatches: false` only when something else limits the number of keys.

Store the active generation outside the process if you run several
instances or restart workers:

```ts
import { CacheStack, RedisGenerationStore } from 'layercache'

const generations = new RedisGenerationStore({ client: redis })
const generation = await generations.getOrInitialize(1)

const cache = new CacheStack([...], { generation })

// Later, atomically rotate all future keys and apply that generation locally.
const nextGeneration = await generations.bump()
cache.bumpGeneration(nextGeneration)
```

#### `cache.bumpGeneration()`

Increments the generation.

#### `cache.getGeneration()`

Returns the current generation number.

---

### Lifecycle

#### `cache.disconnect(): Promise<void>`

Shuts the cache down and unsubscribes from the invalidation bus.

---

## Cache layers

All layers implement the `CacheLayer` interface:

```ts
interface CacheLayer {
  readonly name: string
  readonly defaultTtl?: number
  readonly isLocal?: boolean

  get<T>(key: string): Promise<T | null>
  getEntry?<T>(key: string): Promise<unknown | null>
  getMany?<T>(keys: string[]): Promise<Array<unknown | null>>
  set(key: string, value: unknown, ttl?: number): Promise<void>
  setMany?(entries: Array<{ key: string; value: unknown; ttl?: number }>): Promise<void>
  delete(key: string): Promise<void>
  deleteMany?(keys: string[]): Promise<void>
  clear(): Promise<void>
  keys?(): Promise<string[]>
  forEachKey?(visitor: (key: string) => void | Promise<void>): Promise<void>
  has?(key: string): Promise<boolean>
  ttl?(key: string): Promise<number | null>
  size?(): Promise<number>
  ping?(): Promise<boolean>
  dispose?(): Promise<void>
}
```

### MemoryLayer

Stores values in the process. Evicts by LRU, LFU, or FIFO at a maximum size you set.

```ts
new MemoryLayer({
  ttl: 60_000,
  maxSize: 5_000,
  name: 'memory'    // default
})
```

### RedisLayer

Stores values in Redis through ioredis. Compression, serializers, and a key prefix are optional.

```ts
new RedisLayer({
  client: redis,
  ttl: 300_000,
  prefix: 'myapp:cache:',
  compression: 'gzip',
  compressionThreshold: 1_024,
  commandTimeoutMs: 200,
  serializer: new MsgpackSerializer(),
  name: 'redis',
  allowUnprefixedClear: false
})
```

`commandTimeoutMs` limits how long each Redis command can take. A slower command fails with an error, so `CacheStack` can degrade the layer instead of waiting for it.

#### Redis Cluster

Use one `RedisLayer` backed by an [ioredis Cluster client](https://github.com/redis/ioredis#cluster).
Redis assigns each key to a hash slot and stores it on the owning primary (and
that primary’s configured replicas). Adding several Redis layers to a stack is
not sharding, because the stack can write a copy to each layer.

```ts
import { Cluster } from 'ioredis'
import { CacheStack, MemoryLayer, RedisLayer } from 'layercache'

const cluster = new Cluster([
  { host: 'redis-1.internal', port: 6379 },
  { host: 'redis-2.internal', port: 6379 }
])

const cache = new CacheStack([
  new MemoryLayer({ ttl: 15_000, maxSize: 1_000 }), // Optional L1
  new RedisLayer({ client: cluster, prefix: 'myapp:cache:', ttl: 300_000, commandTimeoutMs: 500 })
])

const product = await cache.get('product:42', async () => ({ id: 42, name: 'Example' }))

// When shutting down:
await cache.disconnect()
await cluster.quit()
```

- **Key placement.** Use the layer’s literal `prefix`, not ioredis `keyPrefix`.
  Avoid putting a fixed hash tag such as `{myapp}` in the prefix: it sends all
  entries to one slot. Redis distributes slots, not bytes, and does not route
  around a primary simply because it is low on memory. Use the default primary
  reads for read-after-write behavior; replica reads may lag.
- **Bulk and maintenance.** Single-key commands let ioredis route cross-slot
  reads, writes, and deletes in bounded batches. A batch is not atomic and
  may partially succeed on error. Listing, prefix/pattern invalidation, clear,
  and size inspect the known primaries, not replicas. SCAN is not a snapshot:
  maintenance may miss or revisit keys that move during a reshard or failover.
  Repeat maintenance after topology changes if exact coverage matters.
  Keep a dedicated layer prefix; unprefixed clear and discovery remain opt-in.
- **Related features.** `RedisSingleFlightCoordinator` and
  `RedisGenerationStore` use single-key commands and accept this client. Keep
  lock and generation keys outside the data prefix so clear cannot remove
  metadata. `RedisInvalidationBus` supports regular Cluster pub/sub, not
  sharded pub/sub, and messages are not replayed after a disconnect. Use it
  with an L1 when local copies need cross-process invalidation.
  `RedisFailureBackoffStore` also supports a Cluster client; keep its prefix
  separate from cache data. The default
  tag index is process-local; use a separate standalone (or Sentinel-backed)
  Redis client for `RedisTagIndex` when sharing tags. Its multi-key operations
  are not safe on the Cluster client, and adding a hash tag does not make its
  enumeration cluster-wide.
- **Failures.** ioredis handles topology refresh, MOVED/ASK, and failover for
  key-routed requests. Configure its retry/connect behavior for your deployment.
  If a command ultimately rejects or hits `commandTimeoutMs`, normal
  `CacheStack` error/degradation settings apply; the timeout does not cancel a
  Redis write already in flight. Replication is asynchronous, so a failover
  can lose recent writes or locks. Do not use these locks as a correctness
  guarantee for non-cache side effects.

### DiskLayer

Stores each entry as a file, with atomic writes. It can encrypt or sign the files.

```ts
import { resolve } from 'node:path'

new DiskLayer({
  directory: resolve('./var/cache/layercache'),
  maxFiles: 50_000,
  maxWriteQueueDepth: 10_000,
  name: 'disk'
})
```

`maxWriteQueueDepth` caps pending serialized `set()` / `delete()` work so a
slow disk cannot accumulate unbounded writes. Defaults to 10,000. Set it to
`false` to disable the guard for trusted low-volume environments.

#### At-rest protection

DiskLayer supports AES-256-GCM encryption or HMAC-SHA256 signing to protect cached data on disk:

```ts
new DiskLayer({
  directory: resolve('./var/cache/layercache'),
  encryptionKey: process.env.CACHE_ENCRYPTION_KEY,  // AES-256-GCM encryption
  signingKey: process.env.CACHE_SIGNING_KEY,         // HMAC-SHA256 signing (ignored if encryptionKey is set)
  name: 'disk'
})
```

Encryption also detects changed files, so you do not need a `signingKey` when you set `encryptionKey`.

With `encryptionKey` or `signingKey` set, DiskLayer rejects older unprotected entries. Use `allowLegacyPlaintext: true` only while you migrate them:

```ts
new DiskLayer({
  directory: resolve('./var/cache/layercache'),
  signingKey: process.env.CACHE_SIGNING_KEY,
  allowLegacyPlaintext: true // migration only
})
```

### MemcachedLayer

Stores values in Memcached, with a serializer you choose and bulk operations.

```ts
new MemcachedLayer({
  client: memcachedClient,
  ttl: 300_000,
  name: 'memcached'
})
```

### Custom layers

Implement `CacheLayer` to use another backend:

```ts
class MyCustomLayer implements CacheLayer {
  readonly name = 'custom'
  readonly defaultTtl = 300_000
  readonly isLocal = false

  async get<T>(key: string): Promise<T | null> { /* ... */ }
  async set(key: string, value: unknown, ttl?: number): Promise<void> { /* ... */ }
  async delete(key: string): Promise<void> { /* ... */ }
  async clear(): Promise<void> { /* ... */ }
}
```

---

## Options reference

### CacheStackOptions

| Option | Type | Default | Description |
|---|---|---|---|
| `logger` | `Logger \| boolean` | `false` | Logger instance, or `true` for the default logger |
| `metrics` | `boolean` | `true` | Enable/disable metrics collection |
| `stampedePrevention` | `boolean` | `true` | In-process request deduplication |
| `stampedeMaxInFlight` | `number` | - | Max concurrent in-flight deduplicated requests |
| `stampedeEntryTimeoutMs` | `number` | - | Per-entry timeout for stampede guard |
| `invalidationBus` | `RedisInvalidationBus` | - | Distributed L1 invalidation |
| `tagIndex` | `TagIndex \| RedisTagIndex` | in-memory | Custom tag tracking |
| `generation` | `number` | - | Generation prefix for bulk invalidation |
| `generationCleanup` | `boolean \| { batchSize?: number; maxMatches?: number \| false }` | - | Auto-prune stale generation keys; discovery defaults to 10,000 unique matches |
| `broadcastL1Invalidation` | `boolean` | `false` | Publish writes to peer memory layers |
| `negativeCaching` | `boolean` | `false` | Cache absent results as empty entries |
| `cacheNullValues` | `boolean` | `true` | Cache null fetcher results as regular values |
| `negativeTtl` | `number \| LayerTtlMap` | - | Global TTL for negative cache entries |
| `staleWhileRevalidate` | `number \| LayerTtlMap` | - | Global stale-while-revalidate window (milliseconds) |
| `staleIfError` | `number \| LayerTtlMap` | - | Global stale-if-error window (milliseconds) |
| `failureBackoff` | `number` | - | Suppress per-key origin retries for this many milliseconds after a fetcher fails (requires `failureBackoffStore`) |
| `failureBackoffStore` | `CacheFailureBackoffStore` | - | Shared store for per-key failure backoff |
| `ttlJitter` | `number \| LayerTtlMap` | - | Global TTL jitter (milliseconds) |
| `refreshAhead` | `number \| LayerTtlMap` | - | Global refresh-ahead threshold (milliseconds) |
| `adaptiveTtl` | `boolean \| AdaptiveTtlOptions` | - | Auto-ramp TTLs for hot keys |
| `circuitBreaker` | `CircuitBreakerOptions` | - | Per-fetcher failure tracking |
| `gracefulDegradation` | `boolean \| CacheDegradationOptions` | - | Skip failed layers temporarily and configure single-flight fallback |
| `writePolicy` | `'strict' \| 'best-effort'` | `'strict'` | Write failure behavior |
| `writeStrategy` | `'write-through' \| 'write-behind'` | `'write-through'` | Write batching strategy |
| `writeBehind` | `WriteBehindOptions` | - | Batch size, flush interval, max queue |
| `writeCoordination` | `{ maxPendingWrites?; maxActiveKeys?; maxPendingWritesPerKey? }` | `10000 / 10000 / 1000` | Finite admission limits for per-key write ordering state |
| `fetcherRateLimit` | `RateLimitOptions` | - | Global rate limiting |
| `backgroundRefreshTimeoutMs` | `number` | `30000` | Max time for stale refresh attempts |
| `singleFlightCoordinator` | `RedisSingleFlightCoordinator` | - | Distributed deduplication |
| `singleFlightLeaseMs` | `number` | `3000` | Distributed lock lease between renewals |
| `singleFlightMaxHoldMs` | `number` | `60000` | Maximum Redis lock hold, including renewals |
| `singleFlightTimeoutMs` | `number` | `5000` | Wait timeout for distributed lock |
| `singleFlightPollMs` | `number` | `50` | Polling interval |
| `singleFlightRenewIntervalMs` | `number` | - | Lease renewal cadence |
| `snapshotBaseDir` | `string \| false` | `process.cwd()` | Base directory for file snapshots |
| `snapshotMaxBytes` | `number \| false` | - | Max snapshot file size |
| `snapshotMaxEntries` | `number \| false` | - | Max entries in a snapshot |
| `invalidationMaxKeys` | `number \| false` | - | Safety limit for invalidation scans; retained contended keys count |
| `maxProfileEntries` | `number` | `100000` | Max size before pruning internal maps |

Single-key and bulk writes are ordered per key, so cleanup of a stale write cannot delete newer data. When a write reaches a `writeCoordination` limit, it rejects with `CacheWriteSaturationError`. Slow down new writes, or raise the limit once you know how large your bursts are.

### CircuitBreakerOptions

| Option | Type | Default | Description |
|---|---|---|---|
| `failureThreshold` | `number` | `3` | Consecutive failures before opening the circuit |
| `cooldownMs` | `number` | `30000` | Milliseconds before another fetch attempt is allowed |
| `scope` | `'key' \| 'shared'` | `'key'` | Use per-key buckets or one shared bucket for these options |
| `breakerKey` | `string` | - | Explicit bucket id for grouping related backend dependencies |

If `breakerKey` is provided, it selects the explicit bucket id and takes
precedence over `scope`. Otherwise `scope: 'key'` creates one bucket per cache
key, while `scope: 'shared'` uses one shared bucket for all keys using those
options.

```ts
await cache.get('user:1', fetchFromApi, {
  circuitBreaker: {
    failureThreshold: 2,
    cooldownMs: 60_000,
    scope: 'shared',
    breakerKey: 'users-api'
  }
})
```

### RateLimitOptions

| Option | Type | Default | Description |
|---|---|---|---|
| `maxConcurrent` | `number` | - | Maximum concurrent fetchers in the selected bucket |
| `intervalMs` | `number` | - | Rate-limit window size in milliseconds |
| `maxPerInterval` | `number` | - | Maximum fetches per interval |
| `scope` | `'global' \| 'key' \| 'fetcher'` | `'global'` | Bucket by all fetches, cache key, or fetcher function |
| `bucketKey` | `string` | - | Explicit bucket id for related work |
| `queueOverflow` | `'reject' \| 'bypass'` | `'reject'` | Reject saturated queues or deliberately bypass the limiter |

### Per-operation options

| Option | Type | Description |
|---|---|---|
| `tags` | `string[]` | Tags for tag-based invalidation |
| `ttl` | `number \| LayerTtlMap` | TTL in milliseconds, or per-layer overrides |
| `ttlPolicy` | `string \| object \| function` | `'until-midnight'`, `'next-hour'`, `{ alignTo }`, or custom |
| `negativeCache` | `boolean` | Cache absent results as empty entries |
| `cacheNullValues` | `boolean` | Cache null fetcher results as regular values (default `true`) |
| `negativeTtl` | `number` | Short TTL for misses |
| `staleWhileRevalidate` | `number \| LayerTtlMap` | Return stale and refresh in background |
| `staleIfError` | `number \| LayerTtlMap` | Keep serving stale if refresh fails |
| `failureBackoff` | `number` | Override the stack cooldown for this fetch; requires the stack’s `failureBackoffStore` |
| `evictOnError` | `(error: unknown) => boolean` | Evict on selected fetcher errors instead of serving stale |
| `ttlJitter` | `number \| LayerTtlMap` | +/- random jitter on expiry |
| `slidingTtl` | `boolean` | Reset TTL on every read |
| `refreshAhead` | `number` | Trigger background refresh when TTL drops below threshold |
| `adaptiveTtl` | `AdaptiveTtlOptions` | Auto-ramp TTL for hot keys |
| `circuitBreaker` | `CircuitBreakerOptions` | Per-operation circuit breaker |
| `fetcherRateLimit` | `RateLimitOptions` | Per-operation rate limiting |
| `contextOptions` | `(context) => CacheEntryWriteOptions` | Override stored entry TTLs/tags from `{ key, value, kind }` right before write |
| `shouldCache` | `(value: T) => boolean` | Predicate to skip caching specific results |

---


## Invalidation strategies

### Tag invalidation

```ts
await cache.set('user:123', user, { tags: ['user', 'user:123'] })
await cache.invalidateByTag('user:123')
```

### Exact-key invalidation

```ts
await cache.invalidateByKey('user:123') // alias for delete()
await cache.invalidateByKeys(['user:123', 'user:456']) // alias for mdelete()
```

### Batch tag invalidation

```ts
await cache.invalidateByTags(['tenant:a', 'users'], 'all')
await cache.invalidateByTags(['users', 'posts'], 'any')
```

### Wildcard invalidation

```ts
await cache.invalidateByPattern('user:*')
```

### Prefix invalidation

```ts
await cache.invalidateByPrefix('user:123:')
```

### Expiration without deletion

Use the `expireBy*` methods to keep serving old values as stale instead of removing them.

```ts
await cache.expireByTag('user:123')
await cache.expireByKey('user:123')
await cache.expireByTags(['tenant:a', 'users'], 'all')
await cache.expireByKeys(['user:123', 'user:456'])
await cache.expireByPattern('user:*')
await cache.expireByPrefix('user:123:')
```

### Generation-based invalidation

```ts
cache.bumpGeneration() // instant bulk invalidation without scanning
```

---

## Freshness strategies

### Stale-while-revalidate

```ts
await cache.set('config', config, {
  ttl: 60_000,
  staleWhileRevalidate: 30_000,  // serve stale for 30s while refreshing
  staleIfError: 300_000           // serve stale for 5min if refresh fails
})
```

### Evict on selected fetcher errors

Use `evictOnError` when an origin error means the data is gone, such as after a deletion. Returning
`true` rejects with the original fetcher error rather than serving stale, and
attempts to invalidate the unchanged entry in supported layers and subscribed
instances. Returning
`false` (or throwing from the predicate) leaves the normal stale policy in
place. Circuit breaker, rate limiter, and coordinator errors do not invoke it.

```ts
await cache.get('item:123', fetchItem, {
  staleIfError: 300_000,
  evictOnError: (error) => error instanceof HttpError && [404, 410].includes(error.status)
})
```

A stale-while-revalidate read can still return the old value before the
background fetch finishes. Once that fetch invalidates the key, later reads
miss. As with the fetcher itself, a deduplicated fetch uses the policy from
the operation that runs it. Eviction is skipped if any populated layer no longer
belongs to the write seen by the fetcher. Different layer TTLs are supported
for entries written with a shared write identity. Older entries without an
identity must match exactly, so eviction may be skipped until those entries
are rewritten. Redis verifies and deletes the sampled bytes atomically;
explicitly local layers use the local write queue. An unavailable layer or a
shared backend without conditional deletion, such as Memcached, prevents full invalidation;
the caller still gets the original error. No transaction covers
several cache backends.

### Sliding TTL

```ts
await cache.get('session:abc', fetchSession, { slidingTtl: true })
```

### Adaptive TTL

```ts
await cache.get('popular-post', fetchPost, {
  adaptiveTtl: { hotAfter: 5, step: 60_000, maxTtl: 3_600_000 }
})
```

Adaptive TTL counters are process-local. In multi-instance deployments, each
Node.js process ramps TTLs from its own observed hits, so use explicit TTLs or a
shared Redis counter when every instance must make the same TTL decision.

### Refresh-ahead

```ts
await cache.get('leaderboard', fetchLeaderboard, {
  ttl: 120_000,
  refreshAhead: 30_000 // refresh when <= 30s remain
})
```

### TTL policies

```ts
await cache.set('daily-report', report, { ttlPolicy: 'until-midnight' })
await cache.set('hourly-rollup', rollup, { ttlPolicy: 'next-hour' })
await cache.set('aligned', value, { ttlPolicy: { alignTo: 300_000 } })
await cache.set('custom', value, {
  ttlPolicy: ({ key }) => key.startsWith('hot:') ? 30_000 : 300_000
})
```

### Context-aware entry options

```ts
await cache.get('oauth:token', fetchToken, {
  ttl: 300_000,
  contextOptions: ({ value }) => {
    const token = value as { refreshExpiresInMs: number; tenantId: string }
    return {
      ttl: Math.max(1, token.refreshExpiresInMs),
      tags: ['oauth', `tenant:${token.tenantId}`]
    }
  }
})
```

`contextOptions()` runs immediately before a cache write and overrides static
entry settings on the same call. Use it for value-dependent `ttl`,
`negativeTtl`, `staleWhileRevalidate`, `staleIfError`, `ttlJitter`,
`adaptiveTtl`, or `tags`.

### Per-layer TTL overrides

```ts
await cache.set('session:abc', data, {
  ttl: { memory: 30_000, redis: 3_600_000 }
})
```

### Conditional caching

```ts
const data = await cache.get('api:response', fetchFromApi, {
  shouldCache: (value) => (value as any).status === 200
})
```

---

## Resilience

### Graceful degradation

```ts
new CacheStack([...], {
  gracefulDegradation: { retryAfterMs: 10_000 }
})
```

With distributed single-flight, graceful degradation retries without the lock
when the origin rejects. Set `gracefulDegradation: { retryOriginOnSingleFlightError: false }`
to skip that retry when the coordinator propagates the original origin rejection.
This does not disable fallback when Redis fails to acquire a lock, or change existing
failure backoff and stale-value handling.

### Circuit breaker

```ts
new CacheStack([...], {
  circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000 }
})

// Per-operation
await cache.get('fragile-key', fetch, {
  circuitBreaker: { failureThreshold: 3, cooldownMs: 10_000 }
})
```

### Shared per-key fetch failure backoff

Use the same Redis deployment and dedicated backoff prefix on every replica of
a logical cache. If storing data and backoff in the same database, use a
separate, nonempty data prefix so scans never include backoff entries. Leave this option off if you do not want shared backoff.

```typescript
import { CacheStack, MemoryLayer, RedisFailureBackoffStore, RedisLayer } from 'layercache'

const cache = new CacheStack(
  [new MemoryLayer(), new RedisLayer({ client: redis, prefix: 'catalog:data:' })],
  {
    staleIfError: 300_000,
    failureBackoff: 10_000,
    failureBackoffStore: new RedisFailureBackoffStore({ client: redis, prefix: 'catalog:backoff' })
  }
)
```

The first failure still surfaces the original error when no stale value is
available. On subsequent attempts during cooldown, reads with a fetcher reuse
an eligible stale value without calling the origin or throw
`CacheFailureBackoffError` (with `retryAfterMs`) on a cold miss. Fresh hits and
reads without a fetcher are unchanged. The cooldown does not extend any stale
window or store the origin error message. Successful read-through writes,
`set()`, and `mset()` clear it. Normal deletes, bulk deletes, tag invalidation,
and pattern invalidation leave it intact. To retry an exact key immediately after
fixing the origin, opt in when deleting or invalidating it:

```ts
await cache.invalidateByKey('catalog:42', { resetFailureBackoff: true })
// cache.delete('catalog:42', { resetFailureBackoff: true }) does the same.
await cache.get('catalog:42', loadProduct, { failureBackoff: 60_000 })
```

A per-call `failureBackoff` takes precedence over the stack default when that
fetch starts a new cooldown. It does not shorten a cooldown already in the
shared store. You can configure the store without a default to back off only on
calls that provide a duration; calls without a duration do not consult it.
An error matched by `evictOnError` does not start a cooldown. A stale background
refresh checks for an active cooldown before taking a distributed lock, and an
allowed attempt still checks it atomically before calling the origin.

A Redis failure or command timeout (1 second by default) disables backoff for
the affected operation rather than failing the cache read or write.

Backoff is per key, not a process-wide circuit breaker. Use a distributed
single-flight coordinator as well if concurrent first attempts must be
deduplicated. Overlapping fetch attempts cannot put a key back into cooldown
after a completed write or explicit reset; the Redis store invalidates the
prior generation atomically. Custom stores must implement the same atomic
semantics. The token for a running attempt expires after five minutes by default. If your
fetchers take longer, raise the store’s `attemptTtlMs`. With the default, the
store does not record failures that arrive later than that.

### Write policies

```ts
// Strict (default): fail if any layer fails
new CacheStack([...], { writePolicy: 'strict' })

// Best-effort: only fail if every layer fails
new CacheStack([...], { writePolicy: 'best-effort' })
```

### Scoped fetcher rate limiting

```ts
await cache.get('user:123', fetchUser, {
  fetcherRateLimit: { maxConcurrent: 1, scope: 'key' }
})
```

---

## Compression & serialization

### Compression

```ts
new RedisLayer({
  client: redis,
  ttl: 300_000,
  compression: 'gzip',         // or 'brotli'
  compressionThreshold: 1_024  // skip compression for small values
})
```

For large values such as HTML fragments, API responses, or documents of several MB, use `compression: 'brotli'` with a threshold around `1_024 * 1_024`. Small values then skip compression, and large values use less bandwidth.

### MessagePack serializer

```ts
import { MsgpackSerializer } from 'layercache'

new RedisLayer({
  client: redis,
  ttl: 300_000,
  serializer: new MsgpackSerializer()
})
```

---

## Distributed features

### Distributed single-flight

```ts
import { RedisSingleFlightCoordinator } from 'layercache'

const coordinator = new RedisSingleFlightCoordinator({ client: redis })

new CacheStack([...], {
  singleFlightCoordinator: coordinator,
  singleFlightLeaseMs: 3_000,
  singleFlightTimeoutMs: 5_000,
  singleFlightMaxHoldMs: 60_000
})
```

The lock winner checks for a fresh value again before calling the origin, both
on the initial acquire and after the waiter’s retry. Normal waiters only poll.
The extra read pass avoids a duplicate fetch if the previous owner just
populated the key. Configure renewal below the initial lease; the default
renews halfway through a normal lease (minimum interval: 100 ms).
A fetch that loses its lease while waiting to write skips the cache write.
Lease-protected fetch results write through to remote layers instead of going
into the write-behind queue. A backend write already in flight cannot be recalled.

If the origin fetch rejects and releasing the Redis lock also fails, you get
the origin error. Layercache reports the release failure as a
separate `single-flight` error with `phase: 'release'`. Graceful degradation
does not retry the failed origin call outside the lock. A release failure
after a successful fetch still counts as a coordinator error.

### Cross-server L1 invalidation

```ts
import { RedisInvalidationBus } from 'layercache'

const bus = new RedisInvalidationBus({
  publisher: redis,
  subscriber: new Redis(),
  // Sign messages with HMAC-SHA256 so subscribers can verify authenticity.
  // Without signing, any client that can publish to the channel can forge
  // invalidation messages. Use requireSignature: true to fail fast when the
  // secret is missing in a given environment.
  signingSecret: process.env.LAYERCACHE_INVALIDATION_SECRET,
  requireSignature: process.env.NODE_ENV === 'production'
})

new CacheStack([...], {
  invalidationBus: bus,
  broadcastL1Invalidation: true
})
```

### Distributed tag index

```ts
import { RedisTagIndex } from 'layercache'

const tagIndex = new RedisTagIndex({
  client: redis,
  prefix: 'myapp:tag-index',
  knownKeysShards: 16
})

new CacheStack([...], { tagIndex })
```

RedisTagIndex updates the forward and reverse membership sets atomically
on its standalone or Sentinel-backed Redis server when the client may run
`EVAL` and its `TYPE`, `SMEMBERS`, `SADD`, `SREM`, and `DEL` commands.
Clients explicitly denied `EVAL` or its read-only `TYPE` preflight use a
non-atomic update that preserves unchanged forward memberships. Full removal
and retagging use `DEL` on the reverse key; retagging rebuilds it with
`SADD`, so neither needs `SREM` on reverse keys. When a scripted retag
detects an intervening index update, its retry keeps the current and requested
tags rather than dropping the concurrent writer’s tags. This may retain an
extra tag until the next uncontended retag. For a cache delete without
authoritative pruning, a detected conflict leaves the newer index intact
instead of retrying removal. Without scripting, concurrent updates are still
not atomic. Upgrade all writers sharing the index; no key migration is required.

Without authoritative pruning, a cache read miss leaves Redis index metadata
alone because it cannot distinguish expiration from a concurrent write or a
temporary read failure. Entries may remain indexed after expiry; use explicit
deletion or invalidation to remove them, or enable pruning where supported.

The cache value and tag membership are separate operations: an invalidation
that overlaps a tagged write can still miss a value whose tags have not been
registered yet. For a write-through operation, awaiting successful tag
registration before invalidating avoids this particular window. Deferred writes
and competing processes require separate coordination. Use an external
serialization policy if invalidation must exclude overlapping writers.

Fallback serializer migration compares the stored bytes before rewriting and preserves the existing Redis TTL. If the bytes have changed, the key is gone, or scripting is not permitted, the original read result is still returned without rewriting the stored value.

#### Prune expired Redis tag members

Pruning is opt-in. Enable it only when all of these are true:

- A single RedisLayer is the authoritative value store.
- The index uses the same ioredis client instance as that layer, on standalone Redis or a Sentinel primary.
- You set a nonempty index prefix, and pass the exact nonempty prefix of the RedisLayer. The two prefixes must not overlap.
- The stack uses the default `write-through` strategy.

CacheStack rejects `write-behind`, multiple layers, and a client or value prefix that does not match. A stack with pruning enabled stays in write-through mode even if you change the options object later.

With write-behind, a lookup or sweep could remove a fresh tag while its value is still queued. If you need write-behind, leave `authoritativeValuePrefix` unset. Tag invalidation still works without pruning.

To commit a cache value and its tag memberships together, add `atomicValueWrites: true` to
`RedisTagIndex` alongside `authoritativeValuePrefix`. This is opt-in, requires Redis 7 or later,
and keeps the same single-layer standalone or Sentinel write-through requirements. The
client needs `EVAL`, `TYPE`, `SMEMBERS`, `SET`, `SADD`, `SREM`, and `DEL` on the
corresponding value and index keys. Scripts denied by the backend do not fall back to a
value-only write.

This covers `CacheStack.set`, origin fills and refreshes, and each entry of `mset` separately
(not the batch as a transaction). An entry failure stops the batch without rolling back
previously committed entries. Only acknowledged entries that remain current count as
successful writes or trigger write invalidation; with graceful degradation the call
can resolve after a partial batch. Omitted tags preserve existing memberships; an explicit
empty tag list removes them. Direct Redis writes and snapshot import are not converted.
Enable it on every writer that shares the index and value prefixes to avoid mixing atomic
and legacy writers. This does not cancel queued Redis writes after a timeout; if an atomic write completes late,
its value and tag memberships are applied together. It does not make whole-tag invalidation
a transaction or protect Redis keys from independent eviction.

Example with write-through:

```ts
import { CacheStack, RedisLayer, RedisTagIndex } from 'layercache'

const values = new RedisLayer({ client: redis, prefix: 'myapp:values:', ttl: 60_000 })
const tagIndex = new RedisTagIndex({
  client: redis,
  prefix: 'myapp:tags',
  authoritativeValuePrefix: 'myapp:values:'
})
const cache = new CacheStack([values], { tagIndex })
```

Tag, prefix, and pattern lookups prune members before they count matches. They check whether the values exist in one pipeline per scan page. Each missing value then needs a separate index check. Redis rechecks payload existence atomically with index removal on lookups, sweeps, confirmed cache misses, and after cache deletes. If a new value is already present, its index entries stay. Every key that still has a value stays indexed, including stale values and keys without a TTL.

A contended member whose tags cannot be verified after retries stays indexed and counts toward `invalidationMaxKeys`. If it takes the result over the limit, invalidation fails before deleting any matching value. A sweep is not a consistent snapshot.

With `slidingTtl`, Redis extends the TTL only if the stored bytes still match the bytes that were read. If the value is gone or its bytes changed, the read can still return a hit, but Redis writes nothing. A key restored with identical bytes can still get the extension. A sliding read removes a value it cannot decode only while those same bytes are still stored.

With `gracefulDegradation`, a failed or skipped cache read does not count as proof that index entries are stale. If cleanup after a miss fails on the authoritative Redis store, Layercache reports the error and still calls the origin. If the shared layer is already degraded, Layercache returns the fetched value without writing or indexing it.

The fetched result is also not rejected when an index update fails after an origin write, or when the layer enters cooldown after an acknowledged origin write. In both cases, Layercache tries to discard only the value from that write. If Redis rejects the cleanup, or an unacknowledged write reaches Redis later, the value can stay until you remove it or its TTL (if set) expires. This cleanup is best-effort, not an atomic write of value and tags. Explicit writes, tag lookups, and sweeps still report index failures.

**Redis permissions for pruning.** Give the shared Redis account access to the value prefix and the index prefix, not to the whole database. Redis checks the key arguments to `EVAL` before it runs the script, and it can reject read-only access to the value prefix (verified on Redis 7.0). In addition to the RedisLayer and regular tag-index permissions, allow:

| Where | Redis commands |
|---|---|
| Lookup and sweep | `SSCAN`, `EXISTS`, `SMEMBERS`, `EVAL` |
| Inside the pruning script | `EXISTS`, `SCARD`, `SISMEMBER`, `TYPE`, `SREM`, `DEL` |
| Inside the sliding TTL and corrupt-value cleanup scripts (only when used) | `GET`, `SET`, `DEL` on the value prefix |

Allowing `EVAL` does not grant permission to its commands. The pruning script only reads the value key; its `SREM` and `DEL` act on index keys. It checks the set types and, when available, Redis command permissions before mutating any index keys. The restricted-permission fallback for tag updates does not apply to pruning or conditional sliding TTL. If the Redis account cannot run these commands, leave `authoritativeValuePrefix` unset.

Lookups do not prune shards that nobody reads. For those, schedule a job that prunes one page per run and passes the returned cursor to the next run until it is null. The default argument starts a new pass; Redis SCAN COUNT is a hint and the number scanned can vary. Reset saved cursors when either shard count changes.

For a shard-count reduction, set `previousKnownKeysShards` to the old count (for example, `knownKeysShards: 2, previousKnownKeysShards: 3`). Prefix and pattern lookups and pruning sweeps still visit the old numbered shards, while writes use the new layout. Keep this setting while older writers or live entries depend on the retired shards. This does not require database-wide `SCAN`. Coordinate the change across writers. A completed sweep does not migrate live entries or entries without a TTL. Keep transition reads enabled until those entries are gone or have been repopulated under the new layout.

```ts
let cursor: string | null = null

async function pruneTagIndexPage() {
  const page = await tagIndex.pruneMissingKeys(cursor ?? undefined)
  cursor = page.cursor
  return page // { cursor, scanned, missing }
}
```

Do not use this mode if a value can still exist in Memory, Disk, Cluster, another Redis database or a different client key-prefix namespace. All writers must use compatible payload-first tag tracking with the same data location; this mode does not support writers that reserve a tag before writing the corresponding payload. A Redis miss in those topologies does not prove an entry is gone. No migration or Redis 8 requirement is introduced.

---

## Event hooks

`CacheStack` extends `EventEmitter`:

| Event | Payload |
|---|---|
| `hit` | `{ key, layer }` |
| `miss` | `{ key }` |
| `set` | `{ key }` |
| `delete` | `{ key }` |
| `stale-serve` | `{ key, state, layer }` |
| `stampede-dedupe` | `{ key }` |
| `backfill` | `{ key, fromLayer, toLayer }` |
| `warm` | `{ key }` |
| `error` | `{ event, context }` |

```ts
cache.on('hit',   ({ key, layer }) => metrics.inc('cache.hit', { layer }))
cache.on('miss',  ({ key })        => metrics.inc('cache.miss'))
cache.on('error', ({ event, context }) => logger.error(event, context))
```

---

## Framework integrations

### Express

```ts
import { createExpressCacheMiddleware } from 'layercache'

app.get('/api/users', createExpressCacheMiddleware(cache, {
  ttl: 30_000,
  tags: ['users'],
  keyResolver: (req) => `user:${req.url}`
}), handler)
```

### Fastify

```ts
import { createFastifyLayercachePlugin } from 'layercache'

await fastify.register(createFastifyLayercachePlugin(cache, {
  statsPath: '/cache/stats'
}))
```

### Hono

```ts
import { createHonoCacheMiddleware } from 'layercache'

app.use('/api/*', createHonoCacheMiddleware(cache, { ttl: 60_000 }))
```

### tRPC

```ts
import { createTrpcCacheMiddleware } from 'layercache'

// keyResolver is required: it must include every input and context attribute
// that affects procedure output (including the authenticated user, if any).
const cacheMiddleware = createTrpcCacheMiddleware<unknown, unknown, { id?: string }>(cache, 'trpc', {
  keyResolver: (input, path, _type, context) => `${context?.id ?? 'anon'}:${path}:${JSON.stringify(input)}`,
  ttl: 60_000
})
export const cachedProcedure = t.procedure.use(cacheMiddleware)
```

### GraphQL

```ts
import { cacheGraphqlResolver } from 'layercache'

const resolvers = {
  Query: {
    user: cacheGraphqlResolver(cache, 'user', (_root, { id }) => db.findUser(id), {
      keyResolver: (_root, { id }) => id,
      ttl: 300_000
    })
  }
}
```

### NestJS

Use `CacheStack` directly in your NestJS modules:

```ts
import { CacheStack, MemoryLayer, RedisLayer } from 'layercache'
import Redis from 'ioredis'

@Module({
  providers: [
    {
      provide: 'CACHE',
      useFactory: () => new CacheStack([
        new MemoryLayer({ ttl: 60_000 }),
        new RedisLayer({ client: new Redis(), ttl: 300_000 })
      ])
    }
  ],
  exports: ['CACHE']
})
export class CacheModule {}
```

> The separate `@cachestack/nestjs` package was removed in v1.3.2. Import directly from `layercache` instead.

### OpenTelemetry

```ts
import { createOpenTelemetryPlugin } from 'layercache'

createOpenTelemetryPlugin(cache, tracer)
```

By default, the plugin exports `layercache.key_hash` instead of raw cache keys. To export raw keys, ask for them:

```ts
createOpenTelemetryPlugin(cache, tracer, { includeRawKeyAttributes: true })
```

### Stats HTTP handler

The handler returns 403 for every request unless you pass an `authorize` callback.

```ts
import { createCacheStatsHandler } from 'layercache'
import { authorizeStatsRequest } from './auth'
import http from 'node:http'

const statsHandler = createCacheStatsHandler(cache, { authorize: authorizeStatsRequest })
http.createServer(statsHandler).listen(9090)
```

Write the callback so that it also denies requests when the key is not configured:

```ts
// auth.ts
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

export function authorizeStatsRequest(request: unknown) {
  const apiKey = process.env.STATS_API_KEY
  if (!apiKey) return false

  const { headers } = request as IncomingMessage
  const actual = Buffer.from(headers.authorization ?? '')
  const expected = Buffer.from(`Bearer ${apiKey}`)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
```

The callback can also return a promise. To return a status other than 403 for denied requests, set `unauthorizedStatusCode`.

---

## Admin CLI

Inspect and invalidate Redis-backed caches from the terminal.

```bash
npx layercache stats      --redis redis://localhost:6379
npx layercache keys       --redis redis://localhost:6379 --pattern "user:*"
npx layercache invalidate --redis redis://localhost:6379 --tag user:123
npx layercache invalidate --redis redis://localhost:6379 --pattern "session:*"
```

Invalidating the whole cache requires `--force`. That covers the default pattern and any pattern made only from `*` and `?`, such as `*`, `**`, and `?*`:

```bash
npx layercache invalidate --redis redis://localhost:6379 --pattern "*" --force
npx layercache invalidate --redis redis://localhost:6379 --pattern "?*" --force
```

---

## Debug logging

```bash
DEBUG=layercache:debug node server.js
```

Or pass a logger instance:

```ts
new CacheStack([...], {
  logger: {
    debug(message, context) { myLogger.debug(message, context) }
  }
})
```

---

> [Back to README](../README.md)
