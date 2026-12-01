import type Redis from 'ioredis'
import { describe, expect, it, vi } from 'vitest'
import { CacheStack } from '../../src/CacheStack'
import { MemoryLayer } from '../../src/layers/MemoryLayer'
import { RedisSingleFlightCoordinator } from '../../src/singleflight/RedisSingleFlightCoordinator'
import { createTestRedis, realRedisTest } from '../helpers/test-redis'

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

describe('RedisSingleFlightCoordinator', () => {
  it('rejects invalid commandTimeoutMs values', () => {
    const client = {
      set: vi.fn(),
      eval: vi.fn()
    } as unknown as Redis

    expect(() => new RedisSingleFlightCoordinator({ client, commandTimeoutMs: 0 })).toThrow(/positive number/i)
    expect(() => new RedisSingleFlightCoordinator({ client, commandTimeoutMs: Number.NaN })).toThrow(/positive number/i)
  })

  it('times out slow lock acquisition when commandTimeoutMs is configured', async () => {
    const client = {
      set: vi.fn(async () => {
        await sleep(40)
        return 'OK'
      }),
      eval: vi.fn(async () => 1)
    } as unknown as Redis
    const coordinator = new RedisSingleFlightCoordinator({
      client,
      commandTimeoutMs: 10
    })

    await expect(
      coordinator.execute(
        'user:1',
        { leaseMs: 1_000, waitTimeoutMs: 100, pollIntervalMs: 10 },
        async () => 'worker',
        async () => 'waiter'
      )
    ).rejects.toThrow(/timed out after 10ms/i)
  })

  it('aborts the worker before an unrenewed lease can expire', async () => {
    vi.useFakeTimers()
    try {
      const client = {
        set: vi.fn(async () => 'OK'),
        eval: vi.fn(async () => 1)
      } as unknown as Redis
      const coordinator = new RedisSingleFlightCoordinator({ client })
      const worker = coordinator.execute(
        'user:1',
        { leaseMs: 100, renewIntervalMs: 100, waitTimeoutMs: 100, pollIntervalMs: 10 },
        async (lease) => {
          expect(lease?.isActive()).toBe(true)
          await new Promise<void>((resolve) =>
            lease?.signal?.addEventListener('abort', () => resolve(), { once: true })
          )
          expect(lease?.isActive()).toBe(false)
        },
        async () => expect.unreachable('must obtain the lease')
      )
      let settled = false
      void worker.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(80)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(19)
      expect(settled).toBe(true)
      await worker
      expect(client.eval).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('extends validity on successful renewal but not when the lock token is lost', async () => {
    vi.useFakeTimers()
    try {
      const evaluate = vi
        .fn(async () => 1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0)
      const client = { set: vi.fn(async () => 'OK'), eval: evaluate } as unknown as Redis
      const coordinator = new RedisSingleFlightCoordinator({ client })
      const aborted = vi.fn()
      const worker = coordinator.execute(
        'user:1',
        { leaseMs: 100, renewIntervalMs: 60, waitTimeoutMs: 100, pollIntervalMs: 10 },
        async (lease) => {
          await new Promise<void>((resolve) =>
            lease?.signal?.addEventListener(
              'abort',
              () => {
                aborted()
                resolve()
              },
              { once: true }
            )
          )
          expect(lease?.isActive()).toBe(false)
        },
        async () => expect.unreachable('must obtain the lease')
      )
      await vi.advanceTimersByTimeAsync(100)
      expect(evaluate).toHaveBeenCalledOnce()
      expect(aborted).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(20)
      await worker
      expect(aborted).toHaveBeenCalledOnce()
      expect(evaluate).toHaveBeenCalledTimes(3) // Two renewals, then release.
    } finally {
      vi.useRealTimers()
    }
  })

  realRedisTest.it('executes the worker only once for concurrent calls on the same key', async () => {
    const client = createTestRedis()
    const coordinator = new RedisSingleFlightCoordinator({ client, prefix: 'sf:' })
    let workerCalls = 0

    const options = { leaseMs: 5_000, waitTimeoutMs: 10_000, pollIntervalMs: 50 }

    const results = await Promise.all([
      coordinator.execute(
        'dedup:key1',
        options,
        async () => {
          workerCalls++
          await sleep(100)
          return 'worker'
        },
        async () => 'waiter'
      ),
      coordinator.execute(
        'dedup:key1',
        options,
        async () => {
          workerCalls++
          return 'worker-late'
        },
        async () => 'waiter'
      )
    ])

    expect(workerCalls).toBe(1)
    expect(results).toContain('worker')
    expect(results).toContain('waiter')
  })

  realRedisTest.it('allows independent execution for different keys', async () => {
    const client = createTestRedis()
    const coordinator = new RedisSingleFlightCoordinator({ client, prefix: 'sf:' })
    let aCalls = 0
    let bCalls = 0

    const options = { leaseMs: 5_000, waitTimeoutMs: 10_000, pollIntervalMs: 50 }

    const [resultA, resultB] = await Promise.all([
      coordinator.execute(
        'independent:a',
        options,
        async () => {
          aCalls++
          return 'a'
        },
        async () => 'waiter-a'
      ),
      coordinator.execute(
        'independent:b',
        options,
        async () => {
          bCalls++
          return 'b'
        },
        async () => 'waiter-b'
      )
    ])

    expect(aCalls).toBe(1)
    expect(bCalls).toBe(1)
    expect(resultA).toBe('a')
    expect(resultB).toBe('b')
  })

  realRedisTest.it('aborts a cache fetch at the end of an unrenewed lease and allows the next fetch', async () => {
    const client = createTestRedis()
    const coordinator = new RedisSingleFlightCoordinator({ client, prefix: 'sf:fetch-abort' })
    const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })], {
      singleFlightCoordinator: coordinator,
      singleFlightLeaseMs: 200,
      singleFlightRenewIntervalMs: 200
    })
    const fetcher = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<string>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )

    try {
      await expect(cache.get('hung', fetcher)).rejects.toThrow(/lease no longer valid/)
      expect(fetcher).toHaveBeenCalledOnce()
      await expect(cache.get('hung', async () => 'retried')).resolves.toBe('retried')
    } finally {
      await cache.disconnect()
    }
  })

  realRedisTest.it('allows retry after lease expiration', async () => {
    const client = createTestRedis()
    const coordinator = new RedisSingleFlightCoordinator({ client, prefix: 'sf:' })
    let workerCalled = false

    const shortLease = { leaseMs: 200, waitTimeoutMs: 5_000, pollIntervalMs: 50 }
    const lockKey = `sf:${encodeURIComponent('lease:expire')}`

    await client.set(lockKey, 'orphaned-token', 'PX', 200)
    await sleep(250)

    const result = await coordinator.execute(
      'lease:expire',
      shortLease,
      async () => {
        workerCalled = true
        return 'reacquired'
      },
      async () => 'waiter'
    )

    expect(workerCalled).toBe(true)
    expect(result).toBe('reacquired')
  })
})
