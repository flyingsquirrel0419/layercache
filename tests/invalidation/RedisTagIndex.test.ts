import { Cluster, type Redis } from 'ioredis'
import { describe, expect, it, vi } from 'vitest'
import { CacheStack } from '../../src/CacheStack'
import { RedisTagIndex } from '../../src/invalidation/RedisTagIndex'
import { MemoryLayer } from '../../src/layers/MemoryLayer'
import { RedisLayer } from '../../src/layers/RedisLayer'
import { createTestRedis, realRedisTest } from '../helpers/test-redis'

describe('RedisTagIndex', () => {
  it('tracks tags, supports tag lookups, and removes reverse indexes', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:track' })

    await index.track('user:1', ['team:a', 'role:admin'])
    await index.track('user:2', ['team:a'])

    expect((await index.keysForTag('team:a')).sort()).toEqual(['user:1', 'user:2'])
    await expect(index.tagsForKey('user:1')).resolves.toEqual(expect.arrayContaining(['role:admin', 'team:a']))

    await index.remove('user:1')
    await expect(index.keysForTag('team:a')).resolves.toEqual(['user:2'])
    await expect(index.tagsForKey('user:1')).resolves.toEqual([])
  })

  it('replaces old tag mappings when a key is re-tracked and clears empty indexes safely', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:update' })

    await index.track('user:1', ['team:a', 'role:admin'])
    await index.track('user:1', ['team:b'])
    await index.track('user:2', [])

    await expect(index.keysForTag('team:a')).resolves.toEqual([])
    await expect(index.keysForTag('role:admin')).resolves.toEqual([])
    await expect(index.keysForTag('team:b')).resolves.toEqual(['user:1'])
    await expect(index.tagsForKey('user:2')).resolves.toEqual([])
    await expect(index.tagsForKey('user:1')).resolves.toEqual(['team:b'])

    const empty = new RedisTagIndex({ client: redis, prefix: 'tags:empty' })
    await expect(empty.clear()).resolves.toBeUndefined()
  })

  it('supports prefix scans over tracked keys', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:test' })

    await index.touch('user:1')
    await index.touch('user:2')
    await index.touch('post:1')

    expect((await index.keysForPrefix('user:')).sort()).toEqual(['user:1', 'user:2'])
  })

  it('filters prefix scan results with startsWith for literal safety', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:safe' })

    await index.touch('user[1]:a')
    await index.touch('user1:a')

    await expect(index.keysForPrefix('user[1]:')).resolves.toEqual(['user[1]:a'])
  })

  it('supports sharding the known-keys set for larger indexes', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:sharded', knownKeysShards: 4 })

    await index.touch('user:1')
    await index.touch('user:2')
    await index.touch('post:1')

    expect((await index.keysForPrefix('user:')).sort()).toEqual(['user:1', 'user:2'])
  })

  it('defaults known-key tracking to 16 shards', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:default-shards' })

    await index.touch('user:1')
    await index.touch('user:2')
    await index.touch('post:1')

    const indexKeys = await redis.keys('tags:default-shards:keys*')

    expect(indexKeys).toEqual(expect.arrayContaining([expect.stringMatching(/^tags:default-shards:keys:\d+$/)]))
    expect(indexKeys).not.toContain('tags:default-shards:keys')
    expect((await index.keysForPrefix('user:')).sort()).toEqual(['user:1', 'user:2'])
  })

  it('reads and warns about legacy unsharded known-key sets after the default shard upgrade', async () => {
    const redis = createTestRedis()
    const logger = { warn: vi.fn() }
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:legacy', logger })

    await redis.sadd('tags:legacy:keys', 'user:legacy', 'post:legacy')
    await index.touch('user:sharded')

    await expect(index.keysForPrefix('user:')).resolves.toEqual(expect.arrayContaining(['user:legacy', 'user:sharded']))
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('legacy RedisTagIndex known-key set'),
      expect.objectContaining({ legacyKey: 'tags:legacy:keys' })
    )
  })

  it('migrates legacy known keys into the configured shard layout', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:migrate' })

    await redis.sadd('tags:migrate:keys', 'user:1', 'user:2', 'post:1')

    await expect(index.migrateLegacyKnownKeys()).resolves.toEqual({ migratedKeys: 3 })
    await expect(redis.smembers('tags:migrate:keys')).resolves.toEqual([])
    expect((await index.keysForPrefix('user:')).sort()).toEqual(['user:1', 'user:2'])
  })

  it('supports pattern scans and async visitor helpers', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:visitors', scanCount: 1 })

    await index.track('user:1', ['people'])
    await index.track('user:2', ['people'])
    await index.track('post:1', ['posts'])

    expect((await index.matchPattern('user:*')).sort()).toEqual(['user:1', 'user:2'])

    const byTag: string[] = []
    await index.forEachKeyForTag('people', async (key) => {
      byTag.push(key)
    })
    expect(byTag.sort()).toEqual(['user:1', 'user:2'])

    const byPrefix: string[] = []
    await index.forEachKeyForPrefix('user:', async (key) => {
      byPrefix.push(key)
    })
    expect(byPrefix.sort()).toEqual(['user:1', 'user:2'])

    const byPattern: string[] = []
    await index.forEachKeyMatchingPattern('post:*', async (key) => {
      byPattern.push(key)
    })
    expect(byPattern).toEqual(['post:1'])
  })

  it('clears all index keys and rejects invalid shard counts', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:clear' })

    await index.track('user:1', ['team:a'])
    await index.touch('user:2')
    await index.clear()

    await expect(index.keysForPrefix('user:')).resolves.toEqual([])
    expect(() => new RedisTagIndex({ client: redis, knownKeysShards: 0 })).toThrow(/positive integer/i)
  })
})

realRedisTest.describe('authoritative Redis index pruning', () => {
  it('prunes physically expired membership before the tag invalidation limit counts it', async () => {
    const redis = createTestRedis({ stringNumbers: true })
    const index = new RedisTagIndex({
      client: redis,
      prefix: 'idx',
      authoritativeValuePrefix: 'values:',
      knownKeysShards: 2
    })
    const legacy = new RedisTagIndex({ client: redis, prefix: 'idx', knownKeysShards: 2 })
    const cache = new CacheStack([new RedisLayer({ client: redis, prefix: 'values:', ttl: 60_000 })], {
      tagIndex: index,
      invalidationMaxKeys: 1
    })

    await cache.set('expired', 'short', { ttl: 60, tags: ['shared', 'other'] })
    await cache.set('retained', 'long', { tags: ['shared'] })
    await vi.waitFor(async () => expect(Number(await redis.pttl('values:expired'))).toBe(-2))

    expect((await legacy.keysForTag('shared')).sort()).toEqual(['expired', 'retained'])
    await expect(cache.invalidateByTag('shared')).resolves.toBeUndefined()
    expect(Number(await redis.exists('values:retained'))).toBe(0)
    await expect(legacy.keysForTag('other')).resolves.toEqual([])
    await expect(legacy.tagsForKey('expired')).resolves.toEqual([])
    await expect(legacy.keysForPrefix('exp')).resolves.toEqual([])
  })

  it('preserves actual stale, rewritten, sliding and persistent payloads and sweeps cold shards', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({
      client: redis,
      prefix: 'idx',
      authoritativeValuePrefix: 'values:',
      scanCount: 1,
      knownKeysShards: 2
    })
    const legacy = new RedisTagIndex({ client: redis, prefix: 'idx', knownKeysShards: 1 })
    const cache = new CacheStack([new RedisLayer({ client: redis, prefix: 'values:', ttl: 60_000 })], {
      tagIndex: index
    })

    await cache.set('stale', 'stale', { ttl: 60, staleWhileRevalidate: 30_000, tags: ['warm'] })
    await cache.set('rewrite', 'first', { ttl: 60_000, tags: ['warm'] })
    await cache.set('rewrite', 'second', { ttl: 60_000 })
    await index.track('persistent', ['warm'])
    await redis.set('values:persistent', 'no-expiry')
    await legacy.track('cold-old', ['cold'])
    await index.track('cold-new', ['cold'])
    await redis.set('values:cold-new', 'temporary', 'PX', 60)
    await vi.waitFor(async () => expect(await redis.pttl('values:cold-new')).toBe(-2))
    // Physical extension is what matters, not expiry information captured at track time.
    await redis.pexpire('values:rewrite', 90_000)
    expect(await redis.pttl('values:stale')).toBeGreaterThan(0)
    expect(await redis.pttl('values:persistent')).toBe(-1)

    let cursor: string | null = null
    let missing = 0
    let pages = 0
    do {
      const page = await index.pruneMissingKeys(cursor ?? undefined)
      cursor = page.cursor
      missing += page.missing
      expect(++pages).toBeLessThan(40)
    } while (cursor !== null)
    expect(missing).toBe(2)
    expect((await index.keysForTag('warm')).sort()).toEqual(['persistent', 'rewrite', 'stale'])
    await expect(legacy.keysForTag('cold')).resolves.toEqual([])
    await expect(legacy.tagsForKey('cold-old')).resolves.toEqual([])
    await expect(legacy.tagsForKey('cold-new')).resolves.toEqual([])
  })

  it('preserves a payload rewritten after the preliminary lookup and before atomic pruning', async () => {
    const redis = createTestRedis()
    const writer = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'idx', authoritativeValuePrefix: 'values:' })
    await index.track('resurrected', ['t'])
    const original = redis.eval.bind(redis)
    const execute = vi.spyOn(redis, 'eval').mockImplementationOnce(async (...args) => {
      await writer.set('values:resurrected', 'new')
      return original(...args)
    })

    await expect(index.keysForTag('t')).resolves.toEqual(['resurrected'])
    expect(execute).toHaveBeenCalledTimes(1)
    await expect(index.tagsForKey('resurrected')).resolves.toEqual(['t'])
    await expect(writer.get('values:resurrected')).resolves.toBe('new')
  })

  it('rechecks the exact reverse tag list if a concurrent retag used the same cardinality', async () => {
    const redis = createTestRedis()
    const writerIndex = new RedisTagIndex({ client: createTestRedis(), prefix: 'idx' })
    const index = new RedisTagIndex({ client: redis, prefix: 'idx', authoritativeValuePrefix: 'values:' })
    await index.track('expired', ['old'])
    const original = redis.eval.bind(redis)
    const execute = vi.spyOn(redis, 'eval').mockImplementationOnce(async (...args) => {
      await writerIndex.track('expired', ['new'])
      return original(...args)
    })

    await expect(index.keysForTag('old')).resolves.toEqual([])
    expect(execute).toHaveBeenCalledTimes(2)
    await expect(writerIndex.keysForTag('new')).resolves.toEqual([])
    await expect(writerIndex.tagsForKey('expired')).resolves.toEqual([])
  })

  it('also removes missing prefix and pattern matches including non-ASCII tag mappings', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'idx', authoritativeValuePrefix: 'values:' })
    await index.track('prefix-dead', ['한글:태그'])
    await index.track('prefix-live', ['한글:태그'])
    await index.track('wild-dead', ['another:tag'])
    await index.track('wild-live', ['another:tag'])
    await redis.mset('values:prefix-live', 'yes', 'values:wild-live', 'yes')
    await expect(index.keysForPrefix('prefix-')).resolves.toEqual(['prefix-live'])
    await expect(index.matchPattern('wild-*')).resolves.toEqual(['wild-live'])
    await expect(redis.smembers(`idx:tag:${encodeURIComponent('한글:태그')}`)).resolves.toEqual(['prefix-live'])
    await expect(redis.smembers('idx:tag:another%3Atag')).resolves.toEqual(['wild-live'])
  })
})

it('requires an explicit non-overlapping value prefix for authoritative pruning', async () => {
  const redis = createTestRedis()
  const legacy = new RedisTagIndex({ client: redis, prefix: 'idx' })
  await expect(legacy.pruneMissingKeys()).rejects.toThrow('requires authoritativeValuePrefix')
  for (const prefix of ['', 'idx:', 'idx:child:', 'i']) {
    expect(() => new RedisTagIndex({ client: redis, prefix: 'idx', authoritativeValuePrefix: prefix })).toThrow(
      'nonempty and disjoint'
    )
  }
  expect(() => new RedisTagIndex({ client: redis, authoritativeValuePrefix: 'v:' })).toThrow('explicit nonempty')
  const cluster = new Cluster([], { lazyConnect: true })
  expect(
    () =>
      new RedisTagIndex({
        client: cluster as unknown as Redis,
        prefix: 'idx',
        authoritativeValuePrefix: 'v:'
      })
  ).toThrow('standalone Redis or Sentinel')
  cluster.disconnect()
  const index = new RedisTagIndex({ client: redis, prefix: 'idx', authoritativeValuePrefix: 'v:' })
  for (const cursor of ['-1:0', '10000:0', '0:bad']) {
    await expect(index.pruneMissingKeys(cursor)).rejects.toThrow('invalid cursor')
  }
})

it('rejects a non-authoritative cache topology before enabling pruning', () => {
  const client = createTestRedis()
  const index = new RedisTagIndex({ client, prefix: 'idx', authoritativeValuePrefix: 'v:' })
  const valid = new RedisLayer({ client, prefix: 'v:' })
  const wrongPrefix = new RedisLayer({ client, prefix: 'other:' })
  const wrongClient = new RedisLayer({ client: createTestRedis(), prefix: 'v:' })
  const memory = new MemoryLayer({ ttl: 2000 })
  expect(() => new CacheStack([valid], { tagIndex: index })).not.toThrow()
  for (const layers of [[memory], [memory, valid], [wrongPrefix], [wrongClient]]) {
    expect(() => new CacheStack(layers, { tagIndex: index })).toThrow('single RedisLayer with the same client')
  }
})
