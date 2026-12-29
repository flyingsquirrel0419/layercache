# Tutorial: getting started with layercache

Set up a layercache stack, then add invalidation, stale serving, monitoring, and snapshots.

> [Back to README](../README.md)

---

## Table of contents

1. [Create a cache stack](#1-create-a-cache-stack)
2. [Basic read-through caching](#2-basic-read-through-caching)
3. [Warm critical keys at startup](#3-warm-critical-keys-at-startup)
4. [Wrap service methods](#4-wrap-service-methods)
5. [Use namespaces for organization](#5-use-namespaces-for-organization)
6. [Set up tag-based invalidation](#6-set-up-tag-based-invalidation)
7. [Configure stale serving](#7-configure-stale-serving)
8. [Add resilience](#8-add-resilience)
9. [Monitor with stats & metrics](#9-monitor-with-stats--metrics)
10. [Snapshot before deploys](#10-snapshot-before-deploys)

---

## 1. Create a cache stack

Start with two layers, L1 in memory and L2 in Redis.

```ts
import { CacheStack, MemoryLayer, RedisLayer } from 'layercache'
import Redis from 'ioredis'

const cache = new CacheStack([
  new MemoryLayer({ ttl: 60_000, maxSize: 5_000 }),
  new RedisLayer({
    client: new Redis(),
    ttl: 300_000,
    prefix: 'myapp:cache:',
    compression: 'gzip'
  })
], {
  gracefulDegradation: { retryAfterMs: 10_000 },
  stampedePrevention: true  // on by default
})
```

What each part does:
- Memory (L1) answers repeated reads in ~0.01ms.
- Redis (L2) shares values between instances and answers in ~0.5ms.
- Compression lowers Redis memory use for large values.
- Graceful degradation skips Redis while it is down.

---

## 2. Basic read-through caching

`get()` runs the fetcher on a miss and caches the result.

```ts
// Fetcher runs once on miss, result fills all layers
const user = await cache.get<User>('user:123', () => db.findUser(123))

// Subsequent calls hit L1 (memory) - no DB or Redis call
const sameUser = await cache.get<User>('user:123')
```

With options:

```ts
const user = await cache.get<User>('user:123', () => db.findUser(123), {
  ttl: { memory: 30_000, redis: 600_000 },  // short L1, longer L2
  tags: ['user', 'user:123'],       // for bulk invalidation later
  ttlJitter: 5_000                  // prevent synchronized expiry
})
```

---

## 3. Warm critical keys at startup

Fill the cache before traffic arrives:

```ts
await cache.warm(
  [
    { key: 'config:flags',    fetcher: () => fetchFlags(),    priority: 10 },
    { key: 'catalog:top-100', fetcher: () => fetchCatalog(),  priority: 5 },
    { key: 'pricing:matrix',  fetcher: () => fetchPricing(),  priority: 5 },
  ],
  { concurrency: 4, continueOnError: true }
)
```

Higher `priority` values load first. With `continueOnError`, one failed fetch does not stop the rest.

---

## 4. Wrap service methods

Turn an async function into a cached one. Layercache derives the key from the arguments:

```ts
const getUser = cache.wrap('user', (id: number) => db.findUser(id), {
  ttl: 60_000,
  tags: ['users']
})

// Calls are automatically cached with key "user:123"
const user = await getUser(123)
```

With a custom key resolver:

```ts
const searchProducts = cache.wrap(
  'search',
  (query: string, page: number) => db.search(query, page),
  { keyResolver: (query, page) => `${query}:p${page}`, ttl: 30_000 }
)
```

---

## 5. Use namespaces for organization

Give each area of the app its own key prefix to avoid collisions:

```ts
const users = cache.namespace('users')
const posts = cache.namespace('posts')

await users.set('123', userData)   // stored as "users:123"
await posts.set('456', postData)   // stored as "posts:456"

// Clear only user cache
await users.clear()                // deletes "users:*" only

// Nested namespaces for multi-tenancy
const tenant = cache.namespace('tenant:acme')
const tenantUsers = tenant.namespace('users')
await tenantUsers.set('1', data)   // stored as "tenant:acme:users:1"
```

---

## 6. Set up tag-based invalidation

Tag keys when you write them, then invalidate the whole group when the data changes:

```ts
// Tag related data together
await cache.set('user:123',         user,    { tags: ['user:123'] })
await cache.set('user:123:posts',   posts,   { tags: ['user:123', 'posts'] })
await cache.set('user:123:profile', profile, { tags: ['user:123'] })

// When user 123 updates their profile, invalidate everything related
await cache.invalidateByTag('user:123')
// All three keys are deleted across all layers

// Batch invalidation
await cache.invalidateByTags(['users', 'posts'], 'any')   // either tag
await cache.invalidateByTags(['tenant:a', 'users'], 'all') // both tags
```

For multi-instance deployments, use `RedisTagIndex` so all servers share the same tag state:

```ts
import { RedisTagIndex } from 'layercache'

const tagIndex = new RedisTagIndex({ client: redis, prefix: 'myapp:tags', knownKeysShards: 16 })
const cache = new CacheStack([...], { tagIndex })
```

---

## 7. Configure stale serving

Serve an expired value while Layercache refreshes it in the background:

```ts
const config = await cache.get('app:config', fetchConfig, {
  ttl: 60_000,
  staleWhileRevalidate: 30_000,  // serve stale for 30s while refreshing
  staleIfError: 300_000           // serve stale for 5min if refresh fails
})
```

Add `refreshAhead` to refresh a value before it expires:

```ts
const leaderboard = await cache.get('leaderboard', fetchLeaderboard, {
  ttl: 120_000,
  refreshAhead: 30_000    // start refreshing when <= 30s remain
})
```

---

## 8. Add resilience

Keep serving requests when a cache layer or the origin fails:

```ts
const cache = new CacheStack([...], {
  // Skip failed layers temporarily
  gracefulDegradation: { retryAfterMs: 10_000 },

  // Stop hammering broken upstreams
  circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000 },

  // Rate limit fetcher calls
  fetcherRateLimit: { maxConcurrent: 10 },

  // Don't fail writes if one layer is down
  writePolicy: 'best-effort'
})
```

---

## 9. Monitor with stats & metrics

### Quick stats check

```ts
const stats = cache.getStats()
console.log(stats.metrics)  // { hits, misses, fetches, staleHits, ... }
console.log(stats.layers)   // [{ name, isLocal, degradedUntil }]
```

### HTTP stats endpoint

Use your application's authorization callback (`authorizeStatsRequest` from your own `./auth` module). It must deny requests without valid admin authorization, including when authorization is unconfigured. Without a callback, the handler denies requests by default (403).

```ts
import { createCacheStatsHandler } from 'layercache'
import { authorizeStatsRequest } from './auth'

app.get('/cache/stats', createCacheStatsHandler(cache, { authorize: authorizeStatsRequest }))
```

### Health checks

```ts
const health = await cache.healthCheck()
// [{ layer: 'memory', healthy: true, latencyMs: 0.03 },
//  { layer: 'redis',  healthy: true, latencyMs: 0.41 }]
```

### Event-based monitoring

```ts
cache.on('hit',   ({ key, layer }) => metrics.inc('cache.hit', { layer }))
cache.on('miss',  ({ key })        => metrics.inc('cache.miss'))
cache.on('error', ({ event, ctx }) => logger.error(event, ctx))
```

### Admin CLI

```bash
npx layercache stats --redis redis://localhost:6379
npx layercache keys  --redis redis://localhost:6379 --pattern "user:*"
```

---

## 10. Snapshot before deploys

Save cache state before restarting:

```ts
// Before shutdown
await cache.persistToFile('./cache-snapshot.json')

// After restart
await cache.restoreFromFile('./cache-snapshot.json')
```

Or pass the state between instances in memory:

```ts
const snapshot = await cache.exportState()
await anotherCache.importState(snapshot)
```

---

## Next steps

- [API reference](./api.md): every method and option
- [Migration guide](./migration-guide.md): switch from another library
- [Comparison](./comparison.md): layercache next to other caching libraries
- [Benchmarking](./benchmarking.md): run the benchmark suite

> [Back to README](../README.md)
