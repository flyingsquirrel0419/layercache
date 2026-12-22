import { Cluster, type Redis } from 'ioredis'
import { describe, expect, it, vi } from 'vitest'
import { CacheStack } from '../../src/CacheStack'
import { RedisFailureBackoffStore } from '../../src/backoff/RedisFailureBackoffStore'
import { captureConditionalDelete } from '../../src/internal/ConditionalCacheDelete'
import { READ_FOR_SLIDING_TTL } from '../../src/internal/RedisTagIndexAuthority'
import { RedisTagIndex } from '../../src/invalidation/RedisTagIndex'
import { TagIndex } from '../../src/invalidation/TagIndex'
import { MemoryLayer } from '../../src/layers/MemoryLayer'
import { RedisLayer } from '../../src/layers/RedisLayer'
import { createTestRedis, isRealRedis, realRedisTest } from '../helpers/test-redis'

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
    expect((await first.tagsForKey('user:1')).sort()).toEqual(['final', 'intermediate', 'keep'])
    await expect(first.keysForTag('original')).resolves.toEqual([])
    await expect(first.keysForTag('intermediate')).resolves.toEqual(['user:1'])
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
        '+del',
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

  realRedisTest.it(
    'removes reverse keys with DEL when the ACL only permits SREM on forward and known sets',
    async () => {
      const redis = createTestRedis()
      const username = 'tag-test-del-reverse'
      const prefix = 'tags:acl-remove'
      const unrestricted = new RedisTagIndex({ client: redis, prefix })
      await unrestricted.track('k', ['one', 'two'])
      await redis.acl(
        'SETUSER',
        username,
        'reset',
        'on',
        '>local-test-password',
        '+select',
        `(+smembers +del ~${prefix}:key:*)`,
        `(+srem ~${prefix}:tag:* ~${prefix}:keys ~${prefix}:keys:*)`
      )
      const client = redis.duplicate({ username, password: 'local-test-password', enableReadyCheck: false })
      try {
        await new RedisTagIndex({ client, prefix }).remove('k')
        await expect(unrestricted.tagsForKey('k')).resolves.toEqual([])
        await expect(unrestricted.keysForTag('one')).resolves.toEqual([])
        await expect(unrestricted.keysForTag('two')).resolves.toEqual([])
        await expect(unrestricted.keysForPrefix('k')).resolves.toEqual([])
      } finally {
        client.disconnect()
        await redis.acl('DELUSER', username)
      }
    }
  )

  realRedisTest.it.each([false, true])('retags with legacy scoped ACLs (Lua enabled: %s)', async (useLua) => {
    const redis = createTestRedis()
    const prefix = 'retag:acl'
    const username = 'retag-test-scoped'
    const unrestricted = new RedisTagIndex({ client: redis, prefix })
    await unrestricted.track('k', ['keep', 'old'])
    await redis.pexpire(`${prefix}:tag:keep`, 60_000)
    await redis.acl(
      'SETUSER',
      username,
      'reset',
      'on',
      '>local-test-password',
      '+select',
      `(+smembers +del +sadd ~${prefix}:key:*)`,
      `(+srem +sadd ~${prefix}:tag:* ~${prefix}:keys ~${prefix}:keys:*)`,
      ...(useLua ? [`(+eval +type ~${prefix}:*)`] : [])
    )
    const client = redis.duplicate({ username, password: 'local-test-password', enableReadyCheck: false })
    try {
      const index = new RedisTagIndex({ client, prefix })
      await index.track('k', ['keep', 'new'])
      await expect(unrestricted.tagsForKey('k')).resolves.toEqual(expect.arrayContaining(['keep', 'new']))
      expect(await unrestricted.tagsForKey('k')).toHaveLength(2)
      expect(await redis.pttl(`${prefix}:tag:keep`)).toBeGreaterThan(0)
      await expect(unrestricted.keysForTag('old')).resolves.toEqual([])
      await expect(unrestricted.keysForTag('new')).resolves.toEqual(['k'])
    } finally {
      client.disconnect()
      await redis.acl('DELUSER', username)
    }
  })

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
    for (const previousKnownKeysShards of [0, 2, 2.5, Number.NaN, 65_537]) {
      expect(() => new RedisTagIndex({ client: redis, knownKeysShards: 2, previousKnownKeysShards })).toThrow(
        /previousKnownKeysShards/
      )
    }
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

  it('removes expired keys from the scanned shard after increasing the shard count', async () => {
    const redis = createTestRedis()
    const oldIndex = new RedisTagIndex({ client: redis, prefix: 'grow:index', knownKeysShards: 2 })
    const cache = new CacheStack([new RedisLayer({ client: redis, prefix: 'grow:values:' })], {
      tagIndex: oldIndex
    })
    // Both single-letter keys hash to shard 1 with two shards, to shard 2 with three.
    await cache.set('e', 'expired', { ttl: 60, tags: ['shared'] })
    await cache.set('k', 'live', { ttl: 60_000, tags: ['shared'] })
    await vi.waitFor(async () => expect(await redis.pttl('grow:values:e')).toBe(-2))
    expect((await redis.smembers('grow:index:keys:1')).sort()).toEqual(['e', 'k'])
    const newIndex = new RedisTagIndex({
      client: redis,
      prefix: 'grow:index',
      authoritativeValuePrefix: 'grow:values:',
      knownKeysShards: 3
    })

    const sweep = async () => {
      let cursor: string | null = null
      let missing = 0
      let pages = 0
      do {
        const page = await newIndex.pruneMissingKeys(cursor ?? undefined)
        cursor = page.cursor
        missing += page.missing
        expect(++pages).toBeLessThan(20)
      } while (cursor !== null)
      return missing
    }

    await expect(sweep()).resolves.toBe(1)
    await expect(redis.smembers('grow:index:keys:1')).resolves.toEqual(['k'])
    await expect(newIndex.tagsForKey('e')).resolves.toEqual([])
    await expect(newIndex.keysForTag('shared')).resolves.toEqual(['k'])
    await expect(cache.get('k')).resolves.toBe('live')
    await expect(sweep()).resolves.toBe(0)
  })

  it.each([2, 1])('reads and sweeps retired shards when shrinking from three to %i', async (newCount) => {
    const redis = createTestRedis()
    const indexPrefix = `shrink:${newCount}:index`
    const valuePrefix = `shrink:${newCount}:values:`
    const layer = new RedisLayer({ client: redis, prefix: valuePrefix })
    const oldIndex = new RedisTagIndex({ client: redis, prefix: indexPrefix, knownKeysShards: 3 })
    const oldCache = new CacheStack([layer], { tagIndex: oldIndex })
    // e and k hash to old shard 2; f hashes to old shard 0, retired when the new layout is unnumbered.
    await oldCache.set('e', 'expired', { ttl: 60, tags: ['shared'] })
    await oldCache.set('k', 'live', { tags: ['shared'] })
    await oldCache.set('f', 'also live', { tags: ['other'] })
    await vi.waitFor(async () => expect(await redis.pttl(`${valuePrefix}e`)).toBe(-2))
    expect((await redis.smembers(`${indexPrefix}:keys:2`)).sort()).toEqual(['e', 'k'])

    const newIndex = new RedisTagIndex({
      client: redis,
      prefix: indexPrefix,
      knownKeysShards: newCount,
      previousKnownKeysShards: 3,
      authoritativeValuePrefix: valuePrefix,
      scanCount: 1
    })
    const databaseScan = vi.spyOn(redis, 'scan')
    const newCache = new CacheStack([layer], { tagIndex: newIndex })
    await newCache.set('b', 'new', { tags: ['shared'] })
    await expect(redis.smembers(newCount === 1 ? `${indexPrefix}:keys` : `${indexPrefix}:keys:0`)).resolves.toContain(
      'b'
    )
    await expect(newIndex.keysForPrefix('k')).resolves.toEqual(['k'])
    await expect(newIndex.matchPattern('k*')).resolves.toEqual(['k'])
    await expect(newIndex.keysForPrefix('f')).resolves.toEqual(['f'])

    const sweep = async () => {
      let cursor: string | null = null
      let missing = 0
      let pages = 0
      do {
        const page = await newIndex.pruneMissingKeys(cursor ?? undefined)
        cursor = page.cursor
        missing += page.missing
        expect(++pages).toBeLessThan(20)
      } while (cursor !== null)
      return missing
    }
    await expect(sweep()).resolves.toBe(1)
    await expect(redis.smembers(`${indexPrefix}:keys:2`)).resolves.toEqual(['k'])
    await expect(newIndex.tagsForKey('e')).resolves.toEqual([])
    expect((await newIndex.keysForTag('shared')).sort()).toEqual(['b', 'k'])
    await expect(sweep()).resolves.toBe(0)
    expect(databaseScan).not.toHaveBeenCalled()

    await newCache.invalidateByPattern('k*')
    expect(await redis.exists(`${valuePrefix}k`)).toBe(0)
    expect(await redis.exists(`${valuePrefix}f`)).toBe(1)
    await expect(sweep()).resolves.toBe(1)
    await expect(redis.smembers(`${indexPrefix}:keys:2`)).resolves.toEqual([])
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

  it('counts retained contended members and leaves live values intact when over the limit', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'limit:index', authoritativeValuePrefix: 'limit:values:' })
    const layer = new RedisLayer({ client: redis, prefix: 'limit:values:' })
    const cache = new CacheStack([layer], { tagIndex: index, invalidationMaxKeys: 1 })
    await cache.set('live', 'value', { ttl: 60_000, tags: ['tag'] })
    await index.track('contended', ['tag'])
    const compare = vi.spyOn(redis, 'eval').mockResolvedValue('-1')
    try {
      await expect(cache.invalidateByTag('tag')).rejects.toThrow('Invalidation matched too many keys (2 > 1).')
      await expect(layer.get('live')).resolves.toBe('value')
      expect(compare).toHaveBeenCalledTimes(3)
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

  it('does not drop discoverability if a wrongly typed index key prevents pruning', async () => {
    const redis = createTestRedis()
    const prefix = 'typed:index'
    const index = new RedisTagIndex({
      client: redis,
      prefix,
      authoritativeValuePrefix: 'typed:values:',
      knownKeysShards: 1
    })
    await index.track('k', ['broken'])
    await redis.set(`${prefix}:tag:broken`, 'not a set')
    await expect(index.pruneMissingKeys()).rejects.toThrow(/WRONGTYPE/)
    await expect(redis.smembers(`${prefix}:keys`)).resolves.toEqual(['k'])
    await expect(index.tagsForKey('k')).resolves.toEqual(['broken'])

    await redis.del(`${prefix}:tag:broken`)
    await redis.sadd(`${prefix}:tag:broken`, 'k')
    await expect(index.pruneMissingKeys()).resolves.toMatchObject({ scanned: 1, missing: 1 })
    await expect(redis.smembers(`${prefix}:keys`)).resolves.toEqual([])
    await expect(index.tagsForKey('k')).resolves.toEqual([])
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

it.each(['set', 'mset'] as const)(
  'keeps authoritative pruning write-through for %s after options change',
  async (method) => {
    const client = createTestRedis()
    const prefix = `v:strategy:${method}:`
    const values = new RedisLayer({ client, prefix })
    const index = new RedisTagIndex({
      client,
      prefix: `idx:strategy:${method}`,
      authoritativeValuePrefix: prefix,
      knownKeysShards: 1
    })
    const options: ConstructorParameters<typeof CacheStack>[1] = {
      tagIndex: index,
      writeStrategy: 'write-through',
      writeBehind: { batchSize: 2 }
    }
    const stack = new CacheStack([values], options)
    try {
      const put = (key: string, tags?: string[]) =>
        method === 'set'
          ? stack.set(key, key, { ttl: 60_000, tags })
          : stack.mset([{ key, value: key, options: { ttl: 60_000, tags } }])
      options.writeStrategy = 'write-behind'
      await put('first', ['test-tag'])
      const pruning = await index.pruneMissingKeys()
      await put('second')
      await expect(values.get('first')).resolves.not.toBeNull()
      await stack.invalidateByTag('test-tag')
      await expect(values.get('first')).resolves.toBeNull()
      await expect(values.get('second')).resolves.not.toBeNull()
      expect(pruning).toMatchObject({ scanned: 1, missing: 0 })
    } finally {
      await stack.disconnect()
    }
  }
)

it('allows write-behind with a Redis tag index that does not prune missing values', async () => {
  const client = createTestRedis()
  const values = new RedisLayer({ client, prefix: 'v:' })
  const index = new RedisTagIndex({ client, prefix: 'idx' })
  const stack = new CacheStack([values], { tagIndex: index, writeStrategy: 'write-behind' })
  await stack.disconnect()
})

describe('Redis miss cleanup and sliding TTL', () => {
  it.each([
    ['get', false],
    ['getEntry', false],
    ['mget', false],
    ['get', true],
    ['getEntry', true],
    ['mget', true]
  ] as const)('preserves a write after a %s miss (authoritative: %s)', async (method, authoritative) => {
    const redis = createTestRedis()
    const prefix = 'miss:values:'
    const layer = new RedisLayer({ client: redis, prefix })
    const index = new RedisTagIndex({
      client: redis,
      prefix: 'miss:index',
      ...(authoritative ? { authoritativeValuePrefix: prefix } : {})
    })
    const reader = new CacheStack([layer], { tagIndex: index })
    const writerClient = redis.duplicate()
    const writerLayer = new RedisLayer({ client: writerClient, prefix })
    const writerIndex = new RedisTagIndex({
      client: writerClient,
      prefix: 'miss:index',
      ...(authoritative ? { authoritativeValuePrefix: prefix } : {})
    })
    const writer = new CacheStack([writerLayer], { tagIndex: writerIndex })
    const write = () => writer.set('k', 'new-value', { ttl: 60_000, tags: ['new-tag'] })

    if (method === 'mget') {
      const getMany = layer.getMany.bind(layer)
      vi.spyOn(layer, 'getMany').mockImplementationOnce(async (keys) => {
        const result = await getMany(keys)
        await write()
        return result
      })
      await expect(reader.mget([{ key: 'k' }])).resolves.toEqual([undefined])
    } else {
      const getEntry = layer.getEntry.bind(layer)
      vi.spyOn(layer, 'getEntry').mockImplementationOnce(async (key) => {
        const result = await getEntry(key)
        await write()
        return result
      })
      if (method === 'get') await expect(reader.get('k')).resolves.toBeUndefined()
      else await expect(reader.getEntry('k')).resolves.toBeNull()
    }

    await expect(index.tagsForKey('k')).resolves.toEqual(['new-tag'])
    await writer.invalidateByTag('new-tag')
    await expect(writerLayer.get('k')).resolves.toBeNull()
  })

  it.each(['get', 'getEntry', 'mget'] as const)(
    'degrades an authoritative cleanup failure instead of failing %s',
    async (method) => {
      const redis = createTestRedis()
      const index = new RedisTagIndex({ client: redis, prefix: 'fail:index', authoritativeValuePrefix: 'fail:values:' })
      const layer = new RedisLayer({ client: redis, prefix: 'fail:values:' })
      const cache = new CacheStack([layer], { tagIndex: index, gracefulDegradation: true })
      const error = new Error('Redis command timed out')
      const emitted = vi.fn()
      cache.on('error', emitted)
      await index.track('k', ['tag'])
      vi.spyOn(redis, 'eval').mockRejectedValue(error)

      const origin = vi.fn().mockResolvedValue('origin')
      if (method === 'get') {
        await expect(cache.get('k', origin)).resolves.toBe('origin')
        expect(origin).toHaveBeenCalledTimes(1)
      } else if (method === 'getEntry') {
        await expect(cache.getEntry('k')).resolves.toBeNull()
      } else {
        await expect(cache.mget([{ key: 'k' }, { key: 'also-missing' }])).resolves.toEqual([undefined, undefined])
      }

      expect(emitted).toHaveBeenCalledWith(expect.objectContaining({ operation: 'miss-index-cleanup' }))
      await expect(index.tagsForKey('k')).resolves.toEqual(['tag'])
      await expect(index.keysForTag('tag')).rejects.toBe(error)
    }
  )

  it('avoids calling the index again after a shared Redis read has failed', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'down:index', authoritativeValuePrefix: 'down:values:' })
    const layer = new RedisLayer({ client: redis, prefix: 'down:values:' })
    const cache = new CacheStack([layer], { tagIndex: index, gracefulDegradation: true })
    const evaluate = vi.spyOn(redis, 'eval').mockRejectedValue(new Error('Redis is down'))
    vi.spyOn(layer, 'getEntry').mockRejectedValue(new Error('Redis is down'))

    const origin = vi.fn().mockResolvedValue('origin')
    await expect(cache.get('k', origin)).resolves.toBe('origin')
    expect(origin).toHaveBeenCalledTimes(1)
    expect(evaluate).not.toHaveBeenCalled()
  })

  it('returns batch misses without index cleanup when a Redis bulk read fails', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'down:index', authoritativeValuePrefix: 'down:values:' })
    const layer = new RedisLayer({ client: redis, prefix: 'down:values:' })
    const cache = new CacheStack([layer], { tagIndex: index, gracefulDegradation: true })
    const evaluate = vi.spyOn(redis, 'eval').mockRejectedValue(new Error('Redis is down'))
    vi.spyOn(layer, 'getMany').mockRejectedValue(new Error('Redis is down'))
    await expect(cache.mget([{ key: 'one' }, { key: 'two' }])).resolves.toEqual([undefined, undefined])
    expect(evaluate).not.toHaveBeenCalled()
  })

  it('keeps tags for uncertain bulk misses while still cleaning separate confirmed misses', async () => {
    const client = createTestRedis()
    const values = new RedisLayer({ client, prefix: 'bulk-fail:' })
    const index = new TagIndex()
    const stack = new CacheStack([values], { tagIndex: index, gracefulDegradation: { retryAfterMs: 25 } })
    await stack.set('live', 'cached', { ttl: 60_000, tags: ['live-tag'] })
    await index.track('confirmed', ['dead-tag'])
    vi.spyOn(values, 'getMany').mockRejectedValueOnce(new Error('transient read failure'))
    await expect(stack.mget([{ key: 'live' }])).resolves.toEqual([undefined])
    await expect(index.keysForTag('live-tag')).resolves.toEqual(['live'])
    await vi.waitFor(async () => {
      await stack.mget([{ key: 'confirmed' }])
      await expect(index.keysForTag('dead-tag')).resolves.toEqual([])
    })
    await expect(stack.mget([{ key: 'confirmed' }])).resolves.toEqual([undefined])
    await expect(index.keysForTag('dead-tag')).resolves.toEqual([])
    await stack.invalidateByTag('live-tag')
    await expect(values.get('live')).resolves.toBeNull()
  })

  it('returns a tagged origin result without indexing it once shared Redis is degraded', async () => {
    const redis = createTestRedis()
    const layer = new RedisLayer({ client: redis, prefix: 'degraded-origin:value:' })
    const index = new RedisTagIndex({
      client: redis,
      prefix: 'degraded-origin:index',
      authoritativeValuePrefix: 'degraded-origin:value:'
    })
    const stack = new CacheStack([layer], { tagIndex: index, gracefulDegradation: true })
    await index.track('miss', ['previous-tag'])
    const track = vi.spyOn(index, 'track')
    vi.spyOn(redis, 'eval').mockRejectedValue(new Error('Redis is unavailable'))
    const origin = vi.fn().mockResolvedValue('fresh')
    await expect(stack.get('miss', origin, { tags: ['fresh-tag'] })).resolves.toBe('fresh')
    expect(track).not.toHaveBeenCalled()
    expect(origin).toHaveBeenCalledTimes(1)
    await expect(layer.get('miss')).resolves.toBeNull()
  })

  it.each([false, true])(
    'handles an acknowledged origin write entering cooldown (replacement: %s)',
    async (replace) => {
      const client = createTestRedis()
      const second = client.duplicate()
      const prefix = `acknowledged-cooldown:${replace}:value:`
      const options = { prefix: `acknowledged-cooldown:${replace}:index`, authoritativeValuePrefix: prefix }
      const values = new RedisLayer({ client, prefix })
      const newer = new RedisLayer({ client: second, prefix })
      const index = new RedisTagIndex({ client, ...options })
      const writer = new CacheStack([newer], { tagIndex: new RedisTagIndex({ client: second, ...options }) })
      const stack = new CacheStack([values], { tagIndex: index, gracefulDegradation: true })
      const originalSet = values.set.bind(values)
      const track = vi.spyOn(index, 'track')
      if (!isRealRedis) {
        // The mock lacks binary Lua comparison; integration runs the real compare/delete.
        vi.spyOn(values, captureConditionalDelete).mockImplementation(async (key) => ({
          existed: true,
          stored: await values.getEntry(key),
          deleteIfUnchanged: async () => {
            await values.delete(key)
            return true
          }
        }))
      }
      vi.spyOn(values, 'set').mockImplementationOnce(async (...args) => {
        await originalSet(...args)
        if (replace) await writer.set('k', 'replacement', { tags: ['replacement-tag'] })
        vi.spyOn(values, 'getEntry').mockRejectedValueOnce(new Error('unrelated temporary read failure'))
        await expect(stack.getEntry('other')).resolves.toBeNull()
      })

      await expect(stack.get('k', async () => 'origin', { tags: ['new-tag'] })).resolves.toBe('origin')
      expect(track).not.toHaveBeenCalled()
      await expect(newer.get('k')).resolves.toBe(replace ? 'replacement' : null)
      if (replace) await expect(index.tagsForKey('k')).resolves.toEqual(['replacement-tag'])
    }
  )

  it.each(['owned', 'replaced', 'strict', 'cleanup-fails'] as const)(
    'handles an origin tag-write failure without removing a newer value (%s)',
    async (mode) => {
      const client = createTestRedis()
      const second = client.duplicate()
      const valuePrefix = `origin-tag-failure:${mode}:value:`
      const indexPrefix = `origin-tag-failure:${mode}:index`
      const layer = new RedisLayer({ client, prefix: valuePrefix })
      const newer = new RedisLayer({ client: second, prefix: valuePrefix })
      const indexOptions = { prefix: indexPrefix, authoritativeValuePrefix: valuePrefix }
      const index = new RedisTagIndex({ client, ...indexOptions })
      const writer = new CacheStack([newer], { tagIndex: new RedisTagIndex({ client: second, ...indexOptions }) })
      const stack = new CacheStack([layer], { tagIndex: index, gracefulDegradation: mode !== 'strict' })
      if (!isRealRedis || mode === 'cleanup-fails') {
        // ioredis-mock does not reproduce the binary Lua comparison; keep the
        // real operation for integration and observe its routing in unit tests.
        vi.spyOn(layer, captureConditionalDelete).mockImplementation(async (key) => ({
          existed: true,
          stored: await layer.getEntry(key),
          deleteIfUnchanged: async () => {
            if (mode === 'cleanup-fails') throw new Error('cleanup also failed')
            await layer.delete(key)
            return true
          }
        }))
      }
      const errors = vi.fn()
      stack.on('error', errors)
      const origin = vi.fn().mockResolvedValue('origin')
      const error = new Error('Index registration failed')
      vi.spyOn(index, 'track').mockImplementationOnce(async () => {
        if (mode === 'replaced') await writer.set('k', 'new value', { tags: ['new-tag'] })
        throw error
      })

      const fetched = stack.get('k', origin, { tags: ['origin-tag'] })
      if (mode === 'strict') await expect(fetched).rejects.toBe(error)
      else await expect(fetched).resolves.toBe('origin')
      expect(origin).toHaveBeenCalledTimes(1)
      await expect(newer.get('k')).resolves.toBe(mode === 'owned' ? null : mode === 'replaced' ? 'new value' : 'origin')
      if (mode === 'cleanup-fails') {
        expect(errors).toHaveBeenCalledWith(expect.objectContaining({ operation: 'failed-origin-store-cleanup' }))
      }
      if (mode === 'replaced') {
        await writer.invalidateByTag('new-tag')
        await expect(newer.get('k')).resolves.toBeNull()
      }
    }
  )

  it.each(['bulk-fallback', 'sliding-read', 'write'] as const)(
    'does not destructively clean tags when a cache operation fails (%s)',
    async (mode) => {
      const client = createTestRedis()
      const prefix = `failed-cache-op:${mode}:value:`
      const layer = new RedisLayer({ client, prefix })
      const index = new RedisTagIndex({
        client,
        prefix: `failed-cache-op:${mode}:index`,
        authoritativeValuePrefix: prefix
      })
      const stack = new CacheStack([layer], { tagIndex: index, gracefulDegradation: true })
      const error = new Error('temporary Redis error')
      const cleanup = vi.spyOn(client, 'eval')
      if (mode === 'bulk-fallback') {
        Object.defineProperty(layer, 'getMany', { value: undefined })
        vi.spyOn(layer, 'getEntry').mockRejectedValueOnce(error)
        await expect(stack.mget([{ key: 'k' }])).resolves.toEqual([undefined])
      } else if (mode === 'sliding-read') {
        vi.spyOn(layer, READ_FOR_SLIDING_TTL).mockRejectedValueOnce(error)
        await expect(stack.get('k', undefined, { slidingTtl: true })).resolves.toBeUndefined()
      } else {
        vi.spyOn(layer, 'set').mockRejectedValueOnce(error)
        const track = vi.spyOn(index, 'track')
        await expect(stack.get('k', async () => 'origin', { tags: ['tag'] })).resolves.toBe('origin')
        expect(track).not.toHaveBeenCalled()
        return
      }
      expect(cleanup).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    'does not remove a replacement tag after stack delete (pruning: %s)',
    async (authoritative) => {
      const client = createTestRedis()
      const second = client.duplicate()
      const valuePrefix = `delete-race:${authoritative}:value:`
      const prefix = `delete-race:${authoritative}:index`
      const values = new RedisLayer({ client, prefix: valuePrefix })
      const writerValues = new RedisLayer({ client: second, prefix: valuePrefix })
      const options = { prefix, ...(authoritative ? { authoritativeValuePrefix: valuePrefix } : {}) }
      const index = new RedisTagIndex({ client, ...options })
      const stack = new CacheStack([values], { tagIndex: index })
      const writer = new CacheStack([writerValues], { tagIndex: new RedisTagIndex({ client: second, ...options }) })
      await stack.set('k', 'old', { tags: ['old-tag'] })
      const read = client.smembers.bind(client)
      vi.spyOn(client, 'smembers').mockImplementationOnce(async (key) => {
        const snapshot = await read(key)
        await writer.set('k', 'replacement', { tags: ['new-tag'] })
        return snapshot
      })
      await stack.delete('k')
      await expect(values.get('k')).resolves.toBe('replacement')
      await expect(index.keysForTag('new-tag')).resolves.toEqual(['k'])
      await writer.invalidateByTag('new-tag')
      await expect(writerValues.get('k')).resolves.toBeNull()
    }
  )

  it('retains the current payload tag when an older retag retries', async () => {
    const client = createTestRedis()
    const second = client.duplicate()
    const prefix = 'retag-payload:'
    const values = new RedisLayer({ client, prefix: `${prefix}value:` })
    const writerValues = new RedisLayer({ client: second, prefix: `${prefix}value:` })
    const index = new RedisTagIndex({ client, prefix: `${prefix}index` })
    const stack = new CacheStack([values], { tagIndex: index })
    const writer = new CacheStack([writerValues], {
      tagIndex: new RedisTagIndex({ client: second, prefix: `${prefix}index` })
    })
    await stack.set('k', 'old', { tags: ['old-tag'] })
    const read = client.smembers.bind(client)
    vi.spyOn(client, 'smembers').mockImplementationOnce(async (key) => {
      const snapshot = await read(key)
      await writer.set('k', 'newest', { tags: ['new-tag'] })
      return snapshot
    })
    await stack.set('k', 'earlier', { tags: ['earlier-tag'] })
    await expect(values.get('k')).resolves.toBe('newest')
    await expect(index.keysForTag('new-tag')).resolves.toEqual(['k'])
    await writer.invalidateByTag('new-tag')
    await expect(values.get('k')).resolves.toBeNull()
  })

  it('surfaces cleanup failures when graceful degradation is not enabled', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({
      client: redis,
      prefix: 'strict:index',
      authoritativeValuePrefix: 'strict:values:'
    })
    const layer = new RedisLayer({ client: redis, prefix: 'strict:values:' })
    const cache = new CacheStack([layer], { tagIndex: index })
    const error = new Error('Redis command timed out')
    vi.spyOn(redis, 'eval').mockRejectedValue(error)
    await expect(cache.getEntry('k')).rejects.toBe(error)
  })

  realRedisTest.it.each([false, true])(
    'repairs corrupt sliding payloads without deleting a replacement (replacement: %s)',
    async (replace) => {
      const redis = createTestRedis()
      const layer = new RedisLayer({ client: redis, prefix: 'repair:values:' })
      const index = new RedisTagIndex({
        client: redis,
        prefix: 'repair:index',
        authoritativeValuePrefix: 'repair:values:'
      })
      const cache = new CacheStack([layer], { tagIndex: index })
      await redis.set('repair:values:k', '{')
      await index.track('k', ['tag'])
      if (replace) {
        const original = redis.eval.bind(redis)
        vi.spyOn(redis, 'eval').mockImplementationOnce(async (...args) => {
          await layer.set('k', 'replacement')
          return original(...args)
        })
      }
      await expect(cache.get('k', undefined, { slidingTtl: true })).resolves.toBeUndefined()
      await expect(layer.has('k')).resolves.toBe(replace)
      await expect(index.tagsForKey('k')).resolves.toEqual(replace ? ['tag'] : [])
      if (replace) await expect(layer.get('k')).resolves.toBe('replacement')
    }
  )

  it('does not mistake valid serialized null for a corrupt payload on a sliding read', async () => {
    const redis = createTestRedis()
    const layer = new RedisLayer({ client: redis, prefix: 'repair:values:' })
    const index = new RedisTagIndex({
      client: redis,
      prefix: 'repair:index',
      authoritativeValuePrefix: 'repair:values:'
    })
    const cache = new CacheStack([layer], { tagIndex: index })
    await redis.set('repair:values:k', 'null')
    await expect(cache.get('k', undefined, { slidingTtl: true })).resolves.toBeUndefined()
    await expect(redis.get('repair:values:k')).resolves.toBe('null')
  })

  it('cleans up a miss only if the authoritative value is still missing', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'miss:index', authoritativeValuePrefix: 'miss:values:' })
    const layer = new RedisLayer({ client: redis, prefix: 'miss:values:' })
    const cache = new CacheStack([layer], { tagIndex: index })
    await cache.set('k', 'value', { ttl: 60_000, tags: ['tag'] })
    await layer.delete('k')

    await expect(cache.getEntry('k')).resolves.toBeNull()
    await expect(index.tagsForKey('k')).resolves.toEqual([])
    await expect(redis.smembers('miss:index:tag:tag')).resolves.toEqual([])
  })

  realRedisTest.it('does not recreate an expired payload after its tags are pruned', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'slide:index', authoritativeValuePrefix: 'slide:values:' })
    const layer = new RedisLayer({
      client: redis,
      prefix: 'slide:values:',
      compression: 'gzip',
      compressionThreshold: 1
    })
    const cache = new CacheStack([layer], { tagIndex: index })
    await cache.set('k', 'old-value', { ttl: 60_000, tags: ['old-tag'] })

    const touch = index.touch.bind(index)
    vi.spyOn(index, 'touch').mockImplementationOnce(async (key) => {
      await touch(key)
      await redis.pexpire('slide:values:k', 1)
      await vi.waitFor(async () => expect(await redis.exists('slide:values:k')).toBe(0))
      await expect(index.keysForTag('old-tag')).resolves.toEqual([])
    })

    await expect(cache.get('k', undefined, { slidingTtl: true })).resolves.toBe('old-value')
    await expect(redis.exists('slide:values:k')).resolves.toBe(0)
    await expect(index.tagsForKey('k')).resolves.toEqual([])
  })

  it('does not overwrite a newer tagged value when extending an earlier read', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'slide:index', authoritativeValuePrefix: 'slide:values:' })
    const layer = new RedisLayer({ client: redis, prefix: 'slide:values:' })
    const reader = new CacheStack([layer], { tagIndex: index })
    const writer = new CacheStack([layer], { tagIndex: index })
    await writer.set('k', 'old-value', { ttl: 60_000, tags: ['old-tag'] })

    const touch = index.touch.bind(index)
    vi.spyOn(index, 'touch').mockImplementationOnce(async (key) => {
      await touch(key)
      await writer.set('k', 'new-value', { ttl: 10_000, tags: ['new-tag'] })
    })

    await expect(reader.get('k', undefined, { slidingTtl: true })).resolves.toBe('old-value')
    await expect(layer.get('k')).resolves.toBe('new-value')
    expect(await redis.pttl('slide:values:k')).toBeLessThanOrEqual(10_000)
    await writer.invalidateByTag('new-tag')
    await expect(layer.get('k')).resolves.toBeNull()
  })

  realRedisTest.it('extends both the envelope and Redis TTL without changing tags on an unchanged hit', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'slide:index', authoritativeValuePrefix: 'slide:values:' })
    const layer = new RedisLayer({
      client: redis,
      prefix: 'slide:values:',
      compression: 'gzip',
      compressionThreshold: 1
    })
    const cache = new CacheStack([layer], { tagIndex: index })
    await cache.set('k', 'value', { ttl: 60_000, tags: ['tag'] })
    const before = await layer.getEntry<{ freshUntil: number }>('k')
    await redis.pexpire('slide:values:k', 15_000)
    await new Promise((resolve) => setTimeout(resolve, 25))

    await expect(cache.get('k', undefined, { slidingTtl: true })).resolves.toBe('value')
    expect((await layer.getEntry<{ freshUntil: number }>('k'))?.freshUntil).toBeGreaterThan(before?.freshUntil ?? 0)
    expect(await redis.pttl('slide:values:k')).toBeGreaterThan(50_000)
    await expect(index.keysForTag('tag')).resolves.toEqual(['k'])
  })

  it('keeps the validated authoritative layer even if the caller later replaces its array entry', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({
      client: redis,
      prefix: 'topology:index',
      authoritativeValuePrefix: 'topology:values:'
    })
    const layer = new RedisLayer({ client: redis, prefix: 'topology:values:' })
    const layers = [layer]
    const cache = new CacheStack(layers, { tagIndex: index })
    const unrelated = new RedisLayer({ client: redis, prefix: 'topology:unrelated:' })
    layers[0] = unrelated

    await cache.set('k', 'value', { ttl: 60_000, tags: ['tag'] })
    await expect(layer.get('k')).resolves.toBe('value')
    await expect(unrelated.get('k')).resolves.toBeNull()
    await expect(index.keysForTag('tag')).resolves.toEqual(['k'])
  })
})

describe('atomic authoritative Redis value writes', () => {
  function setup(prefix: string, options?: { timeout?: number; graceful?: boolean }) {
    const client = createTestRedis()
    const valuePrefix = `${prefix}:value:`
    const indexPrefix = `${prefix}:index`
    const layer = new RedisLayer({ client, prefix: valuePrefix, commandTimeoutMs: options?.timeout })
    const index = new RedisTagIndex({
      client,
      prefix: indexPrefix,
      authoritativeValuePrefix: valuePrefix,
      atomicValueWrites: true
    })
    const stack = new CacheStack([layer], { tagIndex: index, gracefulDegradation: options?.graceful })
    return { client, layer, index, stack, valuePrefix, indexPrefix }
  }

  it('rejects opt-in without an authoritative value prefix', () => {
    expect(() => new RedisTagIndex({ client: createTestRedis(), atomicValueWrites: true })).toThrow(
      'requires authoritativeValuePrefix'
    )
  })

  realRedisTest.it.each([
    { graceful: true, duplicate: false },
    { graceful: true, duplicate: true },
    { graceful: false, duplicate: false }
  ])('accounts for the acknowledged batch entries only ($graceful, $duplicate)', async ({ graceful, duplicate }) => {
    const { client, layer, index, indexPrefix } = setup(`atomic-batch-${graceful}-${duplicate}`)
    const publish = vi.fn(async () => {})
    const bus = { publish, subscribe: async () => () => {} }
    const failureBackoffStore = new RedisFailureBackoffStore({ client, prefix: `${indexPrefix}:backoff` })
    const clear = vi.spyOn(failureBackoffStore, 'clear')
    const stack = new CacheStack([layer], {
      tagIndex: index,
      gracefulDegradation: graceful,
      invalidationBus: bus,
      broadcastL1Invalidation: true,
      failureBackoff: 10_000,
      failureBackoffStore
    })
    const set = vi.fn()
    stack.on('set', set)
    stack.on('error', vi.fn())
    await client.set(`${indexPrefix}:tag:broken`, 'not a set')
    try {
      const batch = stack.mset([
        { key: 'first', value: 'saved', options: { tags: ['confirmed'] } },
        { key: duplicate ? 'first' : 'second', value: 'failed', options: { tags: ['broken'] } },
        { key: 'third', value: 'never attempted', options: { tags: ['confirmed'] } }
      ])
      if (graceful) {
        await expect(batch).resolves.toBeUndefined()
      } else {
        await expect(batch).rejects.toThrow('WRONGTYPE')
      }
      await expect(layer.get('first')).resolves.toBe('saved')
      await expect(layer.get('second')).resolves.toBeNull()
      await expect(layer.get('third')).resolves.toBeNull()
      await expect(index.keysForTag('confirmed')).resolves.toEqual(['first'])
      expect(set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: 'first', tags: ['confirmed'] }))
      expect(stack.getMetrics().sets).toBe(1)
      expect(clear).toHaveBeenCalledExactlyOnceWith('first')
      expect(publish).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ scope: 'keys', keys: ['first'], operation: 'write' })
      )

      if (graceful) {
        await stack.set('skipped-single', 'never attempted')
        await expect(layer.get('skipped-single')).resolves.toBeNull()
        expect(set).toHaveBeenCalledTimes(1)
        expect(stack.getMetrics().sets).toBe(1)
        expect(clear).toHaveBeenCalledTimes(1)
        expect(publish).toHaveBeenCalledTimes(1)
      }
    } finally {
      await stack.disconnect()
    }
  })

  realRedisTest.it('keeps TTLs and exact tag semantics for set, mset and retag', async () => {
    const { client, layer, index, stack, valuePrefix } = setup('atomic-retag')
    const set = vi.spyOn(client, 'set')
    await stack.set('k', 'one', { tags: ['a', 'keep'], ttl: 60_000 })
    await expect(layer.get('k')).resolves.toBe('one')
    expect(await client.pttl(`${valuePrefix}k`)).toBeGreaterThan(0)
    await stack.set('k', 'two')
    await expect(index.tagsForKey('k')).resolves.toEqual(expect.arrayContaining(['a', 'keep']))
    await stack.mset([
      { key: 'k', value: 'three', options: { tags: ['keep', 'b'] } },
      { key: 'other', value: 'four', options: { tags: ['b'] } }
    ])
    await expect(index.keysForTag('a')).resolves.toEqual([])
    expect((await index.keysForTag('b')).sort()).toEqual(['k', 'other'])
    await stack.set('k', 'five', { tags: [] })
    await expect(index.tagsForKey('k')).resolves.toEqual([])
    expect(set).not.toHaveBeenCalled()
    await stack.invalidateByTag('b')
    await expect(layer.get('k')).resolves.toBe('five')
    await expect(layer.get('other')).resolves.toBeNull()
  })

  realRedisTest.it('keeps an acknowledged atomic origin write when another read enters cooldown', async () => {
    const { client, layer, index, stack } = setup('atomic-cooldown', { graceful: true })
    const publish = vi.fn()
    stack.on('set', publish)
    const run = client.eval.bind(client)
    const dispatch = vi.spyOn(client, 'eval').mockImplementation(async (script, n, ...args) => {
      const result = await run(script, n, ...args)
      if (script.includes('atomicValueWrites requires Redis 7')) {
        vi.spyOn(layer, 'getEntry').mockRejectedValueOnce(new Error('unrelated temporary read failure'))
        await expect(stack.getEntry('other')).resolves.toBeNull()
      }
      return result
    })
    try {
      await expect(stack.get('k', async () => 'origin', { tags: ['tag'] })).resolves.toBe('origin')
      await expect(layer.get('k')).resolves.toBe('origin')
      await expect(index.keysForTag('tag')).resolves.toEqual(['k'])
      expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: 'k' }))
    } finally {
      dispatch.mockRestore()
    }
  })

  realRedisTest.it('an origin timeout can complete late without leaving an untagged value', async () => {
    const { client, layer, index, stack } = setup('atomic-late', { timeout: 100, graceful: true })
    const second = client.duplicate()
    const other = new CacheStack([new RedisLayer({ client: second, prefix: 'atomic-late:value:' })], {
      tagIndex: new RedisTagIndex({
        client: second,
        prefix: 'atomic-late:index',
        authoritativeValuePrefix: 'atomic-late:value:',
        atomicValueWrites: true
      })
    })
    const run = client.eval.bind(client)
    let deliver!: () => void
    const hold = new Promise<void>((resolve) => {
      deliver = resolve
    })
    let lateWrite: Promise<unknown> | undefined
    const dispatch = vi.spyOn(client, 'eval').mockImplementation((script, n, ...args) => {
      if (script.includes('atomicValueWrites requires Redis 7')) {
        lateWrite = hold.then(() => run(script, n, ...args))
        return lateWrite
      }
      return run(script, n, ...args)
    })
    const errors = vi.fn()
    stack.on('error', errors)
    try {
      await expect(stack.get('k', async () => 'late', { tags: ['origin-tag'] })).resolves.toBe('late')
      expect(lateWrite).toBeDefined()
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({ operation: 'write' }))
      await expect(layer.get('k')).resolves.toBeNull()
      deliver()
      await lateWrite
      await expect(index.keysForTag('origin-tag')).resolves.toEqual(['k'])
      await expect(layer.get('k')).resolves.toBe('late')
      await other.invalidateByTag('origin-tag')
      await expect(layer.get('k')).resolves.toBeNull()
    } finally {
      deliver()
      await lateWrite?.catch(() => {})
      dispatch.mockRestore()
    }
  })

  realRedisTest.it('retries a retag when another CacheStack changed memberships after the snapshot', async () => {
    const { client, layer, index, stack, valuePrefix, indexPrefix } = setup('atomic-contention')
    const otherClient = client.duplicate()
    const other = new CacheStack([new RedisLayer({ client: otherClient, prefix: valuePrefix })], {
      tagIndex: new RedisTagIndex({
        client: otherClient,
        prefix: indexPrefix,
        authoritativeValuePrefix: valuePrefix,
        atomicValueWrites: true
      })
    })
    await stack.set('k', 'original', { tags: ['old'] })
    const readTags = client.smembers.bind(client)
    vi.spyOn(client, 'smembers').mockImplementationOnce(async (key) => {
      const snapshot = await readTags(key)
      await other.set('k', 'competing', { tags: ['competing'] })
      return snapshot
    })
    await stack.set('k', 'winner', { tags: ['winning'] })
    await expect(layer.get('k')).resolves.toBe('winner')
    await expect(index.keysForTag('old')).resolves.toEqual([])
    await expect(index.keysForTag('competing')).resolves.toEqual([])
    await expect(index.keysForTag('winning')).resolves.toEqual(['k'])
  })

  realRedisTest.it('does not fall back to SET if an ACL denies atomic membership updates', async () => {
    const { client, layer, index, stack, valuePrefix, indexPrefix } = setup('atomic-acl')
    await stack.set('k', 'old', { tags: ['old'] })
    const username = 'layercache-atomic-no-srem'
    await client.acl(
      'SETUSER',
      username,
      'on',
      'nopass',
      'allkeys',
      '+cluster',
      '+info',
      '+select',
      '+eval',
      '+type',
      '+smembers',
      '+set',
      '+sadd',
      '+del'
    )
    const restricted = client.duplicate({ username, password: undefined })
    try {
      const writer = new CacheStack([new RedisLayer({ client: restricted, prefix: valuePrefix })], {
        tagIndex: new RedisTagIndex({
          client: restricted,
          prefix: indexPrefix,
          authoritativeValuePrefix: valuePrefix,
          atomicValueWrites: true
        })
      })
      await expect(writer.set('k', 'new', { tags: ['new'] })).rejects.toThrow(/NOPERM.*SREM/)
      await expect(layer.get('k')).resolves.toBe('old')
      await expect(index.tagsForKey('k')).resolves.toEqual(['old'])
      await expect(index.keysForTag('new')).resolves.toEqual([])
    } finally {
      restricted.disconnect()
      await client.acl('DELUSER', username)
    }
  })

  realRedisTest.it('does not change the existing value or tags when an index set has the wrong type', async () => {
    const { client, layer, index, stack, indexPrefix } = setup('atomic-wrong-type')
    await stack.set('k', 'old', { tags: ['old'] })
    await client.set(`${indexPrefix}:tag:broken`, 'not a set')
    await expect(stack.set('k', 'new', { tags: ['broken'] })).rejects.toThrow('WRONGTYPE')
    await expect(layer.get('k')).resolves.toBe('old')
    await expect(index.tagsForKey('k')).resolves.toEqual(['old'])
  })
})
