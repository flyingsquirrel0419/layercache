import { afterEach, describe, expect, it, vi } from 'vitest'
import { CacheStack } from '../../src/CacheStack'
import { MemoryLayer } from '../../src/layers/MemoryLayer'
import type { CacheFetcherContext, CacheSingleFlightCoordinator } from '../../src/types'

function untilAborted({ signal }: CacheFetcherContext<string>): Promise<string> {
  signal.throwIfAborted()
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

describe('read-through fetch cancellation', () => {
  afterEach(() => vi.useRealTimers())

  it('aborts a timed-out stale refresh, counts its timeout once, and allows a new refresh', async () => {
    vi.useFakeTimers()
    const warn = vi.fn()
    const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })], {
      backgroundRefreshTimeoutMs: 50,
      logger: { warn }
    })
    await cache.set('key', 'stale', { ttl: 1, staleWhileRevalidate: 1_000 })
    await vi.advanceTimersByTimeAsync(2)

    const fetcher = vi.fn(untilAborted)
    await expect(cache.get('key', fetcher)).resolves.toBe('stale')
    await vi.advanceTimersByTimeAsync(50)

    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher.mock.calls[0]?.[0].signal.aborted).toBe(true)
    expect(cache.getMetrics().refreshErrors).toBe(1)
    expect(warn).toHaveBeenCalledExactlyOnceWith('background-refresh-timeout', expect.objectContaining({ key: 'key' }))
    expect(cache.getStats().backgroundRefreshes).toBe(0)

    await expect(cache.get('key', async () => 'updated')).resolves.toBe('stale')
    await vi.advanceTimersByTimeAsync(0)
    await expect(cache.get('key')).resolves.toBe('updated')
    await cache.disconnect()
  })

  it.each(['stale-if-error', 'miss'] as const)(
    'does not abort a background fetch that a foreground %s still needs',
    async (mode) => {
      vi.useFakeTimers()
      const cache = new CacheStack([new MemoryLayer()], {
        backgroundRefreshTimeoutMs: 50,
        stampedeEntryTimeoutMs: 100
      })
      await cache.set('key', 'old', {
        ttl: 1,
        staleWhileRevalidate: 9,
        staleIfError: mode === 'stale-if-error' ? 100 : 0
      })
      await vi.advanceTimersByTimeAsync(2)
      let finish!: (value: string) => void
      const work = new Promise<string>((resolve) => {
        finish = resolve
      })
      const refresh = vi.fn((context: CacheFetcherContext<string>) => Promise.race([work, untilAborted(context)]))
      const foreground = vi.fn(async () => 'separate fetch')
      try {
        await expect(cache.get('key', refresh)).resolves.toBe('old')
        await vi.advanceTimersByTimeAsync(20)
        const read = cache.get('key', foreground).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        )
        await vi.advanceTimersByTimeAsync(30)

        expect(refresh).toHaveBeenCalledOnce()
        expect(refresh.mock.calls[0]?.[0].signal.aborted).toBe(false)
        expect(cache.getMetrics().refreshErrors).toBe(1)
        expect(cache.getStats().backgroundRefreshes).toBe(0)
        await vi.advanceTimersByTimeAsync(55)
        const lateFetcher = vi.fn(async () => 'duplicate fetch')
        const lateRead = cache.get('key', lateFetcher)
        await vi.advanceTimersByTimeAsync(0)
        finish('fresh')
        await expect(read).resolves.toEqual({ value: 'fresh' })
        expect(lateFetcher).not.toHaveBeenCalled()
        await expect(lateRead).resolves.toBe('fresh')
        await expect(cache.get('key')).resolves.toBe('fresh')
        expect(foreground).not.toHaveBeenCalled()
        expect(cache.getMetrics().refreshErrors).toBe(1)
      } finally {
        finish('fresh')
        await cache.disconnect()
      }
    }
  )

  it('still aborts a lone background refresh with stampede prevention disabled', async () => {
    vi.useFakeTimers()
    const cache = new CacheStack([new MemoryLayer()], {
      backgroundRefreshTimeoutMs: 50,
      stampedePrevention: false
    })
    await cache.set('key', 'old', { ttl: 1, staleWhileRevalidate: 1_000 })
    await vi.advanceTimersByTimeAsync(2)
    const refresh = vi.fn(untilAborted)
    try {
      await expect(cache.get('key', refresh)).resolves.toBe('old')
      await vi.advanceTimersByTimeAsync(50)
      expect(refresh).toHaveBeenCalledOnce()
      expect(refresh.mock.calls[0]?.[0].signal.aborted).toBe(true)
      expect(cache.getStats().backgroundRefreshes).toBe(0)
    } finally {
      await cache.disconnect()
    }
  })

  it('aborts both foreground and background fetches during disconnect', async () => {
    const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })])
    await cache.set('stale-key', 'stale', { ttl: 1, staleWhileRevalidate: 1_000 })
    await vi.waitFor(async () => expect((await cache.inspect('stale-key'))?.isStale).toBe(true))
    const refresh = vi.fn(untilAborted)
    const foreground = vi.fn(untilAborted)

    await expect(cache.get('stale-key', refresh)).resolves.toBe('stale')
    const result = expect(cache.get('miss', foreground)).rejects.toThrow(/disconnecting/)
    await vi.waitFor(() => {
      expect(refresh).toHaveBeenCalledOnce()
      expect(foreground).toHaveBeenCalledOnce()
    })

    await cache.disconnect()
    await result
    expect(refresh.mock.calls[0]?.[0].signal.aborted).toBe(true)
    expect(foreground.mock.calls[0]?.[0].signal.aborted).toBe(true)
  })

  it('does not publish a refresh result that arrives after its fetch ignored cancellation', async () => {
    vi.useFakeTimers()
    const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })], {
      backgroundRefreshTimeoutMs: 50
    })
    await cache.set('key', 'stale', { ttl: 1, staleWhileRevalidate: 1_000 })
    await vi.advanceTimersByTimeAsync(2)

    let finish!: (result: string) => void
    const ignored = new Promise<string>((resolve) => {
      finish = resolve
    })
    const fetcher = vi.fn((_context: CacheFetcherContext<string>) => ignored)
    await expect(cache.get('key', fetcher)).resolves.toBe('stale')
    await vi.advanceTimersByTimeAsync(50)
    expect(fetcher.mock.calls[0]?.[0].signal.aborted).toBe(true)
    expect(cache.getStats().backgroundRefreshes).toBe(1)

    finish('abandoned')
    await vi.advanceTimersByTimeAsync(0)
    await expect(cache.get('key')).resolves.toBe('stale')
    expect(cache.getStats().backgroundRefreshes).toBe(0)
    await cache.disconnect()
  })

  it('rejects an already-revoked lease without calling the origin or degrading', async () => {
    const revoked = AbortSignal.abort(new Error('lease revoked'))
    const coordinator: CacheSingleFlightCoordinator = {
      execute: async (_key, _options, worker) => worker({ signal: revoked, isActive: () => false })
    }
    const cache = new CacheStack([new MemoryLayer()], {
      singleFlightCoordinator: coordinator,
      gracefulDegradation: true
    })
    const fetcher = vi.fn(async () => 'should never run')
    await expect(cache.get('key', fetcher)).rejects.toThrow('lease revoked')
    expect(fetcher).not.toHaveBeenCalled()
    await cache.disconnect()
  })

  it('honors coordinators exposing lease ownership without an abort signal', async () => {
    const coordinator: CacheSingleFlightCoordinator = {
      execute: async (_key, _options, worker) => worker({ isActive: () => false })
    }
    const cache = new CacheStack([new MemoryLayer()], {
      singleFlightCoordinator: coordinator,
      gracefulDegradation: true
    })
    const fetcher = vi.fn(async () => 'should never run')
    await expect(cache.get('key', fetcher)).rejects.toThrow('lease no longer valid')
    expect(fetcher).not.toHaveBeenCalled()
    await cache.disconnect()
  })

  it('does not write a negative entry if the key was invalidated during the fetch', async () => {
    const cache = new CacheStack([new MemoryLayer()], { negativeCaching: true, negativeTtl: 60_000 })
    let finish!: (value: undefined) => void
    const pending = new Promise<undefined>((resolve) => {
      finish = resolve
    })
    const fetcher = vi.fn(() => pending)
    const result = cache.get('key', fetcher)
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    await cache.delete('key')
    finish(undefined)
    await expect(result).resolves.toBeUndefined()
    await expect(cache.getEntry('key')).resolves.toBeNull()
    await cache.disconnect()
  })

  it('passes lease-loss cancellation to the fetcher without retrying outside the coordinator', async () => {
    const lease = new AbortController()
    const coordinator: CacheSingleFlightCoordinator = {
      execute: async (_key, _options, worker) => worker({ signal: lease.signal, isActive: () => !lease.signal.aborted })
    }
    const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })], {
      singleFlightCoordinator: coordinator,
      gracefulDegradation: true
    })
    const fetcher = vi.fn(untilAborted)

    const result = expect(cache.get('locked-key', fetcher)).rejects.toThrow(/lease lost/)
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    lease.abort(new Error('lease lost'))
    await result
    expect(fetcher).toHaveBeenCalledOnce()
    await expect(cache.get('locked-key')).resolves.toBeUndefined()
    await cache.disconnect()
  })
})
