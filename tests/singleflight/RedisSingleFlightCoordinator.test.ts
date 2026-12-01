import type Redis from 'ioredis'
import { describe, expect, it, vi } from 'vitest'
import { CacheStack } from '../../src/CacheStack'
import { MemoryLayer } from '../../src/layers/MemoryLayer'
import { RedisLayer } from '../../src/layers/RedisLayer'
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
      eval: vi.fn(async () => {
        await sleep(40)
        return 'OK'
      })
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
        eval: vi.fn(async () => 1).mockResolvedValueOnce('OK' as never)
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
      expect(client.eval).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('extends validity on successful renewal but not when the lock token is lost', async () => {
    vi.useFakeTimers()
    try {
      const evaluate = vi
        .fn(async (): Promise<number | string> => 1)
        .mockResolvedValueOnce('OK')
        .mockResolvedValueOnce(100)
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
      expect(evaluate).toHaveBeenCalledTimes(2)
      expect(aborted).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(20)
      await worker
      expect(aborted).toHaveBeenCalledOnce()
      expect(evaluate).toHaveBeenCalledTimes(4) // Acquire, two renewals, then release.
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds the initial Redis TTL by the maximum hold even when renewal is disabled', async () => {
    const client = {
      eval: vi.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(1)
    }
    const coordinator = new RedisSingleFlightCoordinator({ client: client as unknown as Redis })

    await coordinator.execute(
      'clamped',
      { leaseMs: 10_000, maxHoldMs: 250, renewIntervalMs: 0, waitTimeoutMs: 300, pollIntervalMs: 10 },
      async (lease) => expect(lease?.isActive()).toBe(true),
      async () => {
        throw new Error('unexpected waiter')
      }
    )

    expect(client.eval.mock.calls[0]?.[4]).toBe('250')
    expect(client.eval).toHaveBeenCalledTimes(2)
  })

  it('validates the maximum hold for direct coordinator users', async () => {
    const client = { eval: vi.fn() }
    const coordinator = new RedisSingleFlightCoordinator({ client: client as unknown as Redis })
    await expect(
      coordinator.execute(
        'invalid',
        { leaseMs: 1_000, maxHoldMs: 0, waitTimeoutMs: 100, pollIntervalMs: 10 },
        async () => 'worker',
        async () => 'waiter'
      )
    ).rejects.toThrow('maxHoldMs must be a positive integer')
    expect(client.eval).not.toHaveBeenCalled()
  })

  it('warns when an explicit waiter budget cannot outlive the crash lease', async () => {
    const client = createTestRedis()
    const coordinator = new RedisSingleFlightCoordinator({ client })
    const warn = vi.fn()
    const defaults = new CacheStack([new MemoryLayer()], {
      singleFlightCoordinator: coordinator,
      logger: { warn }
    })
    expect(warn).not.toHaveBeenCalled()
    const mismatched = new CacheStack([new MemoryLayer()], {
      singleFlightCoordinator: coordinator,
      singleFlightLeaseMs: 10_000,
      logger: { warn }
    })
    expect(warn).toHaveBeenCalledWith('single-flight-wait-timeout-not-longer-than-lease', {
      waitTimeoutMs: 5_000,
      leaseMs: 10_000
    })
    expect(
      () =>
        new CacheStack([new MemoryLayer()], {
          singleFlightCoordinator: coordinator,
          singleFlightMaxHoldMs: 1.5
        })
    ).toThrow('singleFlightMaxHoldMs must be a positive integer')
    await Promise.all([defaults.disconnect(), mismatched.disconnect()])
  })

  it.each(['late value', undefined])(
    'does not cache %s when Redis no longer recognizes the lease owner',
    async (value) => {
      vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] })
      const evaluate = vi.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(0).mockResolvedValueOnce(0)
      const coordinator = new RedisSingleFlightCoordinator({ client: { eval: evaluate } as unknown as Redis })
      const cache = new CacheStack([new MemoryLayer()], {
        singleFlightCoordinator: coordinator,
        singleFlightLeaseMs: 300,
        singleFlightRenewIntervalMs: 50,
        negativeTtl: 60_000
      })
      let finishWorker!: (result: string | undefined) => void
      let signalWorkerStarted!: () => void
      const workerStarted = new Promise<void>((resolve) => {
        signalWorkerStarted = resolve
      })
      const pendingWorker = new Promise<string | undefined>((resolve) => {
        finishWorker = resolve
      })
      const outstanding = cache.get('late', () => {
        signalWorkerStarted()
        return pendingWorker
      })

      try {
        await workerStarted
        await vi.advanceTimersByTimeAsync(150)
        expect(evaluate).toHaveBeenCalledTimes(2)
        finishWorker(value)
        await expect(outstanding).resolves.toBe(value)
        await expect(cache.getEntry('late')).resolves.toBeNull()
      } finally {
        finishWorker(value)
        await outstanding.catch(() => undefined)
        await cache.disconnect()
        vi.useRealTimers()
      }
    }
  )

  realRedisTest.it('lets a waiting stack recover after the hold cap and discards a late owner write', async () => {
    const firstClient = createTestRedis()
    const nextClient = createTestRedis()
    const settings = {
      singleFlightLeaseMs: 250,
      singleFlightRenewIntervalMs: 50,
      singleFlightMaxHoldMs: 700,
      singleFlightTimeoutMs: 1_000,
      singleFlightPollMs: 20
    }
    const createStack = (client: Redis) =>
      new CacheStack([new RedisLayer({ client, ttl: 5_000 })], {
        ...settings,
        singleFlightCoordinator: new RedisSingleFlightCoordinator({ client, prefix: 'hold-cap' })
      })
    const first = createStack(firstClient)
    const next = createStack(nextClient)
    let signalWorkerStarted!: () => void
    let finishWorker!: (value: string) => void
    const workerStarted = new Promise<void>((resolve) => {
      signalWorkerStarted = resolve
    })
    const pendingWorker = new Promise<string>((resolve) => {
      finishWorker = resolve
    })

    const outstanding = first.get('slow', async () => {
      signalWorkerStarted()
      return pendingWorker
    })
    try {
      await workerStarted
      await sleep(375)
      // Past the first 250 ms lease, but still within the 700 ms renewal cap.
      expect(await nextClient.pttl('hold-cap:slow')).toBeGreaterThan(0)

      await expect(next.get('slow', async () => 'replacement')).resolves.toBe('replacement')
      expect(next.getMetrics().singleFlightWaits).toBeGreaterThan(0)
      finishWorker('late value')
      await expect(outstanding).resolves.toBe('late value')
      await expect(next.get('slow')).resolves.toBe('replacement')
    } finally {
      finishWorker('late value')
      await outstanding.catch(() => undefined)
      await Promise.all([first.disconnect(), next.disconnect()])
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
