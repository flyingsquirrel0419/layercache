import { describe, expect, it, vi } from 'vitest'
import { CacheStack } from '../../src/CacheStack'
import { MemoryLayer } from '../../src/layers/MemoryLayer'

describe('stampede options passthrough', () => {
  it('applies stampedeMaxInFlight to CacheStack fetches', async () => {
    const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })], {
      stampedeMaxInFlight: 1
    })

    let release!: () => void
    const first = cache.get('user:1', async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return { id: 1 }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))

    await expect(
      cache.get('user:2', async () => ({
        id: 2
      }))
    ).rejects.toThrow(/in-flight limit/)

    release()
    await expect(first).resolves.toEqual({ id: 1 })
  })

  it('applies stampedeEntryTimeoutMs to CacheStack fetches and allows retry after timeout', async () => {
    const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })], {
      stampedeEntryTimeoutMs: 20
    })

    await expect(
      cache.get('slow:key', async () => {
        await new Promise((resolve) => setTimeout(resolve, 200))
        return 'late'
      })
    ).rejects.toThrow(/timed out/)

    await expect(cache.get('slow:key', async () => 'fresh')).resolves.toBe('fresh')
  })

  it('only cancels the shared fetch when its last waiting caller times out', async () => {
    vi.useFakeTimers()
    try {
      const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })], {
        stampedeEntryTimeoutMs: 50
      })
      const cancelled = vi.fn()
      const fetcher = vi.fn(
        ({ signal }: { signal: AbortSignal }) =>
          new Promise<string>((_, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                cancelled()
                reject(signal.reason)
              },
              { once: true }
            )
          })
      )
      const timeoutA = expect(cache.get('shared', fetcher)).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(20)
      const timeoutB = expect(cache.get('shared', fetcher)).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(30)
      await timeoutA

      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(cancelled).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(20)
      await timeoutB
      expect(cancelled).toHaveBeenCalledOnce()
      await expect(
        cache.get('shared', async ({ signal }) => {
          expect(signal.aborted).toBe(false)
          return 'fresh'
        })
      ).resolves.toBe('fresh')
      await cache.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})
