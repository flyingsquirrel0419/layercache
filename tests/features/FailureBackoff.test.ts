import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CacheFailureBackoffError,
  CacheStack,
  MemoryLayer,
  RedisFailureBackoffStore,
  RedisLayer,
  RedisSingleFlightCoordinator
} from '../../src/index'
import type { CacheStackOptions } from '../../src/types'
import { createTestRedis } from '../helpers/test-redis'

const redisKey = (prefix: string, key: string): string => `${prefix}:backoff:${encodeURIComponent(key)}`
const originFailure = (): Promise<string> => Promise.reject(new Error('origin unavailable'))

describe('shared per-key failure backoff', () => {
  const stacks: CacheStack[] = []

  afterEach(async () => {
    await Promise.all(stacks.splice(0).map((cache) => cache.disconnect()))
  })

  function createCache(prefix: string, options: CacheStackOptions = {}) {
    const redis = createTestRedis()
    const cache = new CacheStack([new MemoryLayer(), new RedisLayer({ client: redis, prefix: `${prefix}:data:` })], {
      failureBackoff: 2_000,
      failureBackoffStore: new RedisFailureBackoffStore({ client: redis, prefix: `${prefix}:backoff` }),
      ...options
    })
    stacks.push(cache)
    return { cache, redis }
  }

  it('validates duration and requires a shared store', () => {
    expect(() => new CacheStack([new MemoryLayer()], { failureBackoff: 10 })).toThrow(/requires a failureBackoffStore/)
    expect(() => new CacheStack([new MemoryLayer()], { failureBackoff: 0.1 })).toThrow(/positive integer/)
  })

  it('checks shared cooldown before entering a rate-limited fetch queue', async () => {
    const { cache } = createCache('rate-limited', { fetcherRateLimit: { maxConcurrent: 1 } })
    const origin = vi.fn(originFailure)
    await expect(cache.get('key', origin)).rejects.toThrow('origin unavailable')
    await expect(cache.get('key', origin)).rejects.toBeInstanceOf(CacheFailureBackoffError)
    expect(origin).toHaveBeenCalledOnce()
  })

  it('rejects invalid Redis duration and never treats the cooldown marker as a generation token', async () => {
    const client = createTestRedis()
    expect(() => new RedisFailureBackoffStore({ client, attemptTtlMs: 0 })).toThrow(RangeError)
    const store = new RedisFailureBackoffStore({ client })
    await expect(store.recordFailure('validation', 'valid-attempt', 2_147_483_648)).rejects.toThrow(RangeError)
    await store.recordFailure('validation', 'cooldown', 100)
    await expect(store.retryAfterMs('validation')).resolves.toBe(0)
  })

  it('serves stale-if-error from a freshly started instance, then retries after cooldown', async () => {
    const { cache: first, redis } = createCache('stale-error', { staleIfError: 60_000 })
    const key = 'api:user'
    await first.set(key, 'stale', { ttl: 60_000 })
    await first.expireByKey(key)
    const failing = vi.fn(originFailure)
    await expect(first.get(key, failing)).resolves.toBe('stale')
    const { cache: second } = createCache('stale-error', { staleIfError: 60_000 })
    const healthy = vi.fn(async () => 'fresh')
    await expect(second.get(key, healthy)).resolves.toBe('stale')
    expect(failing).toHaveBeenCalledTimes(1)
    expect(healthy).not.toHaveBeenCalled()

    // Shorten the Redis TTL without changing the value envelope or sleeping for the full cooldown.
    await redis.pexpire(redisKey('stale-error', key), 1)
    await vi.waitFor(async () => expect(await redis.get(redisKey('stale-error', key))).toBeNull())
    await expect(second.get(key, healthy)).resolves.toBe('fresh')
    expect(healthy).toHaveBeenCalledTimes(1)
    expect(await redis.get(redisKey('stale-error', key))).toBeNull()
  })

  it('suppresses stale-while-revalidate refreshes across instances without rewriting stale TTL', async () => {
    const key = 'search'
    const { cache: a, redis } = createCache('swr', { staleWhileRevalidate: 60_000 })
    const { cache: b } = createCache('swr', { staleWhileRevalidate: 60_000 })
    await a.set(key, 'stale', { ttl: 60_000 })
    await a.expireByKey(key)
    const original = await redis.get('swr:data:search')
    const failing = vi.fn(originFailure)
    await expect(a.get(key, failing)).resolves.toBe('stale')
    await vi.waitFor(async () => expect(await redis.pttl(redisKey('swr', key))).toBeGreaterThan(0))
    const unwanted = vi.fn(async () => 'unexpected')
    await expect(b.get(key, unwanted)).resolves.toBe('stale')
    await b.disconnect()
    expect(unwanted).not.toHaveBeenCalled()
    expect(failing).toHaveBeenCalledTimes(1)
    expect(await redis.get('swr:data:search')).toBe(original)
  })

  it('rejects a cold miss immediately with a typed cooldown error and leaves unrelated keys alone', async () => {
    const { cache: a } = createCache('cold')
    const { cache: b } = createCache('cold')
    const healthy = vi.fn(async () => 'healthy')
    await expect(a.get('broken', originFailure)).rejects.toThrow('origin unavailable')
    await expect(b.get('broken', healthy)).rejects.toBeInstanceOf(CacheFailureBackoffError)
    expect(healthy).not.toHaveBeenCalled()
    await expect(b.get('broken')).resolves.toBeUndefined()
    await expect(b.get('unrelated', healthy)).resolves.toBe('healthy')
  })

  it('clears cooldown on explicit and batched writes, and rejects a late failure after a write', async () => {
    const { cache: a, redis } = createCache('write-fence')
    const { cache: b } = createCache('write-fence')
    await expect(a.get('one', originFailure)).rejects.toThrow('origin unavailable')
    await expect(a.get('two', originFailure)).rejects.toThrow('origin unavailable')
    await b.set('one', 'manual')
    await b.mset([{ key: 'two', value: 'manual-batch' }])
    expect(await redis.get(redisKey('write-fence', 'one'))).toBeNull()
    expect(await redis.get(redisKey('write-fence', 'two'))).toBeNull()

    let failLate!: (error: Error) => void
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const lateFetch = a.get(
      'race',
      () =>
        new Promise<string>((_, reject) => {
          failLate = reject
          started()
        })
    )
    const failed = expect(lateFetch).rejects.toThrow('late origin failure')
    await entered
    await b.set('race', 'new')
    failLate(new Error('late origin failure'))
    await failed
    expect(await redis.get(redisKey('write-fence', 'race'))).toBeNull()
    await expect(b.get('race')).resolves.toBe('new')
  })

  it('does not let a late failure overwrite a newer attempt generation', async () => {
    const { redis } = createCache('generation')
    const store = new RedisFailureBackoffStore({ client: redis, prefix: 'generation:backoff' })
    const first = await store.beginAttempt('key')
    expect(first).toHaveProperty('token')
    if (!('token' in first)) throw new Error('Expected first attempt token')
    await redis.del(redisKey('generation', 'key'))
    const next = await store.beginAttempt('key')
    expect(next).not.toEqual(first)
    await store.recordFailure('key', first.token, 2_000)
    expect(await store.retryAfterMs('key')).toBe(0)
  })

  it('does not retry a failed worker via single-flight graceful degradation', async () => {
    const redis = createTestRedis()
    const singleFlightCoordinator = new RedisSingleFlightCoordinator({ client: redis, prefix: 'sf-fail:lock' })
    const { cache } = createCache('sf-fail', { singleFlightCoordinator, gracefulDegradation: true })
    const failing = vi.fn(originFailure)
    await expect(cache.get('key', failing)).rejects.toThrow('origin unavailable')
    expect(failing).toHaveBeenCalledTimes(1)
    await expect(cache.get('key', failing)).rejects.toBeInstanceOf(CacheFailureBackoffError)
    expect(failing).toHaveBeenCalledTimes(1)
  })

  it('notifies a single-flight waiter of cooldown without taking over the failed fetch', async () => {
    const prefix = 'sf-wait'
    const coordinatorA = new RedisSingleFlightCoordinator({ client: createTestRedis(), prefix })
    const coordinatorB = new RedisSingleFlightCoordinator({ client: createTestRedis(), prefix })
    const { cache: a } = createCache(prefix, { singleFlightCoordinator: coordinatorA })
    const { cache: b } = createCache(prefix, {
      singleFlightCoordinator: {
        execute: (key, options, worker, waiter) =>
          coordinatorB.execute(key, options, worker, () => {
            waiting()
            return waiter()
          })
      },
      singleFlightPollMs: 5
    })

    let waiting!: () => void
    const waiterEntered = new Promise<void>((resolve) => {
      waiting = resolve
    })
    let entered!: () => void
    const workerEntered = new Promise<void>((resolve) => {
      entered = resolve
    })
    let rejectOrigin!: (error: Error) => void
    const worker = expect(
      a.get(
        'key',
        () =>
          new Promise<string>((_, reject) => {
            rejectOrigin = reject
            entered()
          })
      )
    ).rejects.toThrow('origin unavailable')
    await workerEntered

    const shouldNotFetch = vi.fn(async () => 'unexpected')
    const waiter = expect(b.get('key', shouldNotFetch)).rejects.toBeInstanceOf(CacheFailureBackoffError)
    await waiterEntered
    rejectOrigin(new Error('origin unavailable'))
    await Promise.all([worker, waiter])
    expect(shouldNotFetch).not.toHaveBeenCalled()
  })

  it('fails open when the backoff store is unavailable without hiding the original error', async () => {
    const unavailable = vi.fn(async () => {
      throw new Error('backend unavailable')
    })
    const { cache } = createCache('unavailable', {
      failureBackoffStore: {
        retryAfterMs: unavailable,
        beginAttempt: unavailable,
        recordFailure: unavailable,
        clear: unavailable
      }
    })
    await expect(cache.get('broken', originFailure)).rejects.toThrow('origin unavailable')
    await expect(cache.get('working', async () => 'healthy')).resolves.toBe('healthy')
    await expect(cache.get('working')).resolves.toBe('healthy')
  })
})
