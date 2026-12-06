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

  it('reconciles concurrent retags even when the old tag count did not change', async () => {
    const redis = createTestRedis()
    const first = new RedisTagIndex({ client: redis, prefix: 'tags:race' })
    const second = new RedisTagIndex({ client: createTestRedis(), prefix: 'tags:race' })
    await first.track('user:1', ['original', 'keep'])

    // Writer B commits after writer A reads the old reverse set.
    const read = redis.smembers.bind(redis)
    vi.spyOn(redis, 'smembers').mockImplementationOnce(async (key) => {
      const snapshot = await read(key)
      await second.track('user:1', ['intermediate', 'keep'])
      return snapshot
    })

    await first.track('user:1', ['final', 'keep', 'final'])
    expect((await first.tagsForKey('user:1')).sort()).toEqual(['final', 'keep'])
    await expect(first.keysForTag('original')).resolves.toEqual([])
    await expect(first.keysForTag('intermediate')).resolves.toEqual([])
    await expect(first.keysForTag('keep')).resolves.toEqual(['user:1'])
    await expect(first.keysForTag('final')).resolves.toEqual(['user:1'])
  })

  it('removes all forward memberships after a competing retag commits', async () => {
    const redis = createTestRedis()
    const first = new RedisTagIndex({ client: redis, prefix: 'tags:remove-race' })
    const second = new RedisTagIndex({ client: createTestRedis(), prefix: 'tags:remove-race' })
    await first.track('user:1', ['old'])

    const read = redis.smembers.bind(redis)
    vi.spyOn(redis, 'smembers').mockImplementationOnce(async (key) => {
      const snapshot = await read(key)
      await second.track('user:1', ['new'])
      return snapshot
    })

    await first.remove('user:1')
    await expect(first.tagsForKey('user:1')).resolves.toEqual([])
    await expect(first.keysForTag('old')).resolves.toEqual([])
    await expect(first.keysForTag('new')).resolves.toEqual([])
    await expect(first.keysForPrefix('user:')).resolves.toEqual([])
  })

  realRedisTest.it('does not recreate a forward set when rewriting its only member with the same tag', async () => {
    const redis = createTestRedis({ stringNumbers: true })
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:kept' })
    const forwardKey = 'tags:kept:tag:people'
    await index.track('user:1', ['people'])
    await redis.pexpire(forwardKey, 60_000)
    await index.track('user:1', ['people'])

    expect(Number(await redis.pttl(forwardKey))).toBeGreaterThan(0)
    await expect(index.keysForTag('people')).resolves.toEqual(['user:1'])
  })

  realRedisTest.it('leaves membership intact when a forward key has the wrong type', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:wrong-type' })
    await index.track('user:1', ['original'])
    await redis.set('tags:wrong-type:tag:blocked', 'unrelated')

    await expect(index.track('user:1', ['new', 'blocked'])).rejects.toThrow('WRONGTYPE')
    await expect(index.tagsForKey('user:1')).resolves.toEqual(['original'])
    await expect(index.keysForTag('original')).resolves.toEqual(['user:1'])
    await expect(index.keysForTag('new')).resolves.toEqual([])
  })

  it('surfaces sustained contention instead of claiming to have changed memberships', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:contention' })
    await index.track('user:1', ['old'])
    const exec = vi.spyOn(redis, 'eval').mockResolvedValue(0)

    try {
      await expect(index.track('user:1', ['new'])).rejects.toThrow('membership changed repeatedly')
      expect(exec).toHaveBeenCalledTimes(8)
    } finally {
      exec.mockRestore()
    }

    await expect(index.tagsForKey('user:1')).resolves.toEqual(['old'])
    await expect(index.keysForTag('new')).resolves.toEqual([])
  })

  realRedisTest.it('uses the ioredis prefix for every key in the atomic update', async () => {
    const redis = createTestRedis()
    const client = redis.duplicate({ keyPrefix: 'wrapped:' })
    const index = new RedisTagIndex({ client, prefix: 'tags:prefix' })
    const tag = 'topic:{a} café'
    const forwardKey = 'wrapped:tags:prefix:tag:topic%3A%7Ba%7D%20caf%C3%A9'

    await index.track('user:1', [tag])
    await expect(redis.smembers(forwardKey)).resolves.toEqual(['user:1'])
    await expect(redis.smembers('wrapped:tags:prefix:key:user%3A1')).resolves.toEqual([tag])
    await index.remove('user:1')
    await expect(redis.smembers(forwardKey)).resolves.toEqual([])
  })

  realRedisTest.it.each([false, true])(
    'preserves compatibility with a restricted Redis ACL (EVAL allowed: %s)',
    async (allowEval) => {
      const redis = createTestRedis()
      const prefix = allowEval ? 'tags:acl-type' : 'tags:acl-eval'
      const username = allowEval ? 'tag-test-type' : 'tag-test-eval'
      await redis.acl(
        'SETUSER',
        username,
        'reset',
        'on',
        '>local-test-password',
        `~${prefix}:*`,
        '+select',
        '+smembers',
        '+sadd',
        '+srem',
        ...(allowEval ? ['+eval'] : [])
      )
      const client = redis.duplicate({ username, password: 'local-test-password', enableReadyCheck: false })
      const index = new RedisTagIndex({ client, prefix })

      try {
        const forwardKey = [prefix, 'tag', 'common'].join(':')
        await index.track('user:1', ['common', 'old'])
        await redis.pexpire(forwardKey, 60_000)
        await index.track('user:1', ['common', 'new'])
        expect(Number(await redis.pttl(forwardKey))).toBeGreaterThan(0)
        await expect(index.keysForTag('old')).resolves.toEqual([])
        await expect(index.keysForTag('new')).resolves.toEqual(['user:1'])
        await index.remove('user:1')
        await expect(index.tagsForKey('user:1')).resolves.toEqual([])
        await expect(index.keysForTag('common')).resolves.toEqual([])
        await expect(index.keysForTag('new')).resolves.toEqual([])
      } finally {
        client.disconnect()
        await redis.acl('DELUSER', username)
      }
    }
  )

  it.each([
    "NOPERM this user has no permissions to run the 'eval' command",
    "ERR unknown command 'EVAL'",
    'type-preflight-denied'
  ])('preserves a retained membership on the compatibility path: %s', async (reason) => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:fallback' })
    await index.track('user:1', ['keep', 'old'])
    await redis.pexpire('tags:fallback:tag:keep', 60_000)
    const evaluate = vi.spyOn(redis, 'eval')
    if (reason === 'type-preflight-denied') {
      evaluate.mockResolvedValue(-2)
    } else {
      evaluate.mockRejectedValue(Object.assign(new Error(reason), { name: 'ReplyError' }))
    }

    try {
      await index.track('user:1', ['keep', 'new'])
      expect(Number(await redis.pttl('tags:fallback:tag:keep'))).toBeGreaterThan(0)
      await expect(index.keysForTag('old')).resolves.toEqual([])
      await expect(index.keysForTag('new')).resolves.toEqual(['user:1'])
      await index.remove('user:1')
      await expect(index.tagsForKey('user:1')).resolves.toEqual([])
      await expect(index.keysForTag('keep')).resolves.toEqual([])
      await expect(index.keysForTag('new')).resolves.toEqual([])
    } finally {
      evaluate.mockRestore()
    }
  })

  it.each([
    new Error('Redis operation timed out'),
    Object.assign(new Error("ERR The user executing the script can't run this command or subcommand"), {
      name: 'ReplyError'
    })
  ])('does not fall back after an ambiguous script failure: %s', async (error) => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:script-error' })
    vi.spyOn(redis, 'eval').mockRejectedValueOnce(error)
    const pipeline = vi.spyOn(redis, 'pipeline')

    await expect(index.track('user:1', ['people'])).rejects.toBe(error)
    expect(pipeline).not.toHaveBeenCalled()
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

describe('authoritative Redis index pruning', () => {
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

  it('preserves an expired mapping if its reverse tags are still contended after bounded retries', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'idx:contended', authoritativeValuePrefix: 'values:' })
    await index.track('contended', ['warm'])
    const compare = vi.spyOn(redis, 'eval').mockResolvedValue('-1')
    try {
      await expect(index.keysForTag('warm')).resolves.toEqual(['contended'])
      expect(compare).toHaveBeenCalledTimes(3)
      await expect(index.tagsForKey('contended')).resolves.toEqual(['warm'])
    } finally {
      compare.mockRestore()
    }
  })

  it('does not prune a mapping when the payload existence probe fails', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'idx:incomplete', authoritativeValuePrefix: 'values:' })
    await index.track('uncertain', ['warm'])
    const pipeline = redis.pipeline()
    const exec = vi.spyOn(pipeline, 'exec')
    const createPipeline = vi.spyOn(redis, 'pipeline').mockReturnValue(pipeline)
    try {
      exec.mockResolvedValueOnce(null)
      await expect(index.keysForTag('warm')).rejects.toThrow('incomplete value-existence probe')
      const denied = new Error('EXISTS unavailable')
      exec.mockResolvedValueOnce([[denied, null]])
      await expect(index.keysForTag('warm')).rejects.toBe(denied)
      await expect(index.tagsForKey('uncertain')).resolves.toEqual(['warm'])
    } finally {
      createPipeline.mockRestore()
      exec.mockRestore()
    }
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

it('rejects write-behind when Redis tag pruning is enabled', () => {
  const client = createTestRedis()
  const values = new RedisLayer({ client, prefix: 'v:' })
  const index = new RedisTagIndex({ client, prefix: 'idx', authoritativeValuePrefix: 'v:' })

  expect(() => new CacheStack([values], { tagIndex: index, writeStrategy: 'write-behind' })).toThrow(
    'RedisTagIndex authoritative pruning does not support writeStrategy "write-behind".'
  )
})

it('allows write-behind with a Redis tag index that does not prune missing values', async () => {
  const client = createTestRedis()
  const values = new RedisLayer({ client, prefix: 'v:' })
  const index = new RedisTagIndex({ client, prefix: 'idx' })
  const stack = new CacheStack([values], { tagIndex: index, writeStrategy: 'write-behind' })
  await stack.disconnect()
})
