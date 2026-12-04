import { describe, expect, it, vi } from 'vitest'
import { RedisTagIndex } from '../../src/invalidation/RedisTagIndex'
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

  it('does not fall back after an ambiguous script failure', async () => {
    const redis = createTestRedis()
    const index = new RedisTagIndex({ client: redis, prefix: 'tags:script-timeout' })
    const timeout = new Error('Redis operation timed out')
    vi.spyOn(redis, 'eval').mockRejectedValueOnce(timeout)
    const pipeline = vi.spyOn(redis, 'pipeline')

    await expect(index.track('user:1', ['people'])).rejects.toBe(timeout)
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
