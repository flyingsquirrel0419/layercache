import { describe, expect, it, vi } from 'vitest'
import { CacheStack } from '../../src/CacheStack'
import { MemoryLayer } from '../../src/layers/MemoryLayer'
import { StampedeGuard } from '../../src/stampede/StampedeGuard'
import type { CacheFetcherContext } from '../../src/types'

describe('Stampede prevention', () => {
  it('runs the fetcher once for concurrent requests', async () => {
    const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })])
    let executions = 0

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        cache.get('user:1', async () => {
          executions += 1
          await new Promise((resolve) => setTimeout(resolve, 10))
          return { id: 1 }
        })
      )
    )

    expect(executions).toBe(1)
    expect(results.every((value) => value?.id === 1)).toBe(true)
  })

  it('releases mutex entries after concurrent work completes', async () => {
    const guard = new StampedeGuard()

    await Promise.all(
      Array.from({ length: 25 }, () =>
        guard.execute('shared-key', async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
        })
      )
    )

    expect((guard as unknown as { inFlight: Map<string, unknown> }).inFlight.size).toBe(0)
  })

  it('shares the same in-flight promise for concurrent callers', async () => {
    const guard = new StampedeGuard()
    let executions = 0

    const [first, second, third] = await Promise.all([
      guard.execute('shared-key', async () => {
        executions += 1
        await new Promise((resolve) => setTimeout(resolve, 5))
        return 'value'
      }),
      guard.execute('shared-key', async () => {
        executions += 1
        return 'duplicate'
      }),
      guard.execute('shared-key', async () => {
        executions += 1
        return 'duplicate'
      })
    ])

    expect(first).toBe('value')
    expect(second).toBe('value')
    expect(third).toBe('value')
    expect(executions).toBe(1)
  })

  it('rejects new keys when maxInFlight is exceeded', async () => {
    const guard = new StampedeGuard({ maxInFlight: 2 })
    let resolve1!: () => void
    let resolve2!: () => void
    const p1 = new Promise<void>((resolve) => {
      resolve1 = resolve
    })
    const p2 = new Promise<void>((resolve) => {
      resolve2 = resolve
    })

    const t1 = guard.execute('k1', async () => {
      await p1
      return 'a'
    })
    const t2 = guard.execute('k2', async () => {
      await p2
      return 'b'
    })

    await expect(guard.execute('k3', async () => 'c')).rejects.toThrow(/in-flight limit/)

    resolve1()
    resolve2()
    await Promise.all([t1, t2])
  })

  it('rejects with a timeout when entryTimeoutMs elapses', async () => {
    const guard = new StampedeGuard({ entryTimeoutMs: 20 })

    await expect(
      guard.execute('slow-key', async () => {
        await new Promise((resolve) => setTimeout(resolve, 200))
        return 'late'
      })
    ).rejects.toThrow(/timed out/)
  })

  it('allows a same-key retry while retaining timed-out work against the global capacity limit', async () => {
    const guard = new StampedeGuard({ entryTimeoutMs: 30 })
    let release!: () => void
    let executions = 0
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })

    await expect(
      guard.execute('retry-key', async () => {
        executions += 1
        await blocked
      })
    ).rejects.toThrow(/timed out/)

    await expect(
      guard.execute('retry-key', async () => {
        executions += 1
        return 'retry'
      })
    ).resolves.toBe('retry')
    expect(executions).toBe(2)

    release()
    await blocked
    await new Promise((resolve) => setTimeout(resolve, 0))

    const result = await guard.execute('retry-key', async () => 'success')
    expect(result).toBe('success')
  })

  it('lets new reads replace a timed-out fetch without cancelling its existing waiter', async () => {
    vi.useFakeTimers()
    const cache = new CacheStack([new MemoryLayer()], { stampedeEntryTimeoutMs: 100 })
    let finishOld!: (value: string) => void
    let finishNew!: (value: string) => void
    const oldWork = new Promise<string>((resolve) => {
      finishOld = resolve
    })
    const newWork = new Promise<string>((resolve) => {
      finishNew = resolve
    })
    const oldFetcher = vi.fn((_context: CacheFetcherContext<string>) => oldWork)
    const newFetcher = vi.fn(() => newWork)
    const unexpected = vi.fn(async () => 'unexpected')
    try {
      const first = expect(cache.get('hot', oldFetcher)).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(50)
      const existing = cache.get('hot', unexpected)
      await vi.advanceTimersByTimeAsync(50)
      await first
      expect(oldFetcher.mock.calls[0]?.[0].signal.aborted).toBe(false)

      const replacement = cache.get('hot', newFetcher)
      await vi.advanceTimersByTimeAsync(0)
      expect(newFetcher).toHaveBeenCalledOnce()
      finishNew('replacement')
      await expect(replacement).resolves.toBe('replacement')

      // This waiter joined later and is still within its own deadline.
      finishOld('old')
      await expect(existing).resolves.toBe('old')
      await expect(cache.get('hot')).resolves.toBe('replacement')
      expect(unexpected).not.toHaveBeenCalled()
    } finally {
      finishOld('old')
      finishNew('replacement')
      await cache.disconnect()
      vi.useRealTimers()
    }
  })

  it('cancels detached work after the last old waiter times out without detaching its replacement', async () => {
    vi.useFakeTimers()
    const onEntryTimeout = vi.fn()
    const guard = new StampedeGuard({ maxInFlight: 2, entryTimeoutMs: 100, onEntryTimeout })
    const cancelOld = vi.fn()
    const cancelNew = vi.fn()
    const unexpected = vi.fn(async () => 'unexpected')
    let finishOld!: (value: string) => void
    let finishNew!: (value: string) => void
    const oldWork = new Promise<string>((resolve) => {
      finishOld = resolve
    })
    const newWork = new Promise<string>((resolve) => {
      finishNew = resolve
    })
    try {
      const first = expect(guard.execute('hot', () => oldWork, cancelOld)).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(50)
      const existing = expect(guard.execute('hot', unexpected)).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(50)
      await first
      expect(cancelOld).not.toHaveBeenCalled()

      const replacement = guard.execute('hot', () => newWork, cancelNew)
      await expect(guard.execute('another', unexpected)).rejects.toThrow(/in-flight limit/)
      await vi.advanceTimersByTimeAsync(50)
      await existing
      expect(cancelOld).toHaveBeenCalledOnce()
      expect(cancelNew).not.toHaveBeenCalled()
      expect(onEntryTimeout).toHaveBeenCalledExactlyOnceWith('hot')

      const joined = guard.execute('hot', unexpected)
      finishNew('replacement')
      await expect(replacement).resolves.toBe('replacement')
      await expect(joined).resolves.toBe('replacement')
      expect(unexpected).not.toHaveBeenCalled()
    } finally {
      finishOld('old')
      finishNew('replacement')
      vi.useRealTimers()
    }
  })

  it('does not let timed-out work bypass maxInFlight', async () => {
    const guard = new StampedeGuard({ maxInFlight: 1, entryTimeoutMs: 20 })
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })

    await expect(
      guard.execute('slow-key', async () => {
        await blocked
      })
    ).rejects.toThrow(/timed out/)
    await expect(guard.execute('different-key', async () => 'bypass')).rejects.toThrow(/in-flight limit/)

    release()
    await blocked
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('truncates keys in timeout error messages', async () => {
    const guard = new StampedeGuard({ entryTimeoutMs: 10 })
    const longKey = 'x'.repeat(200)

    try {
      await guard.execute(longKey, async () => {
        await new Promise((resolve) => setTimeout(resolve, 200))
      })
      expect.unreachable('should have thrown')
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('timed out')
      expect(message.length).toBeLessThan(200)
      expect(message).toContain('...')
    }
  })

  it('propagates task rejections before the timeout fires and releases the entry', async () => {
    const guard = new StampedeGuard({ entryTimeoutMs: 100 })

    await expect(
      guard.execute('reject-key', async () => {
        throw new Error('fetch failed')
      })
    ).rejects.toThrow('fetch failed')

    const result = await guard.execute('reject-key', async () => 'recovered')
    expect(result).toBe('recovered')
  })

  it('makes repeated timeout release calls idempotent', () => {
    const guard = new StampedeGuard()
    guard.releaseTimedOut('missing')

    const entry = {
      promise: Promise.resolve('value'),
      references: 0,
      settled: false,
      timedOut: true
    }
    ;(guard as unknown as { inFlight: Map<string, typeof entry> }).inFlight.set('timed-out', entry)
    guard.releaseTimedOut('timed-out')

    expect((guard as unknown as { inFlight: Map<string, unknown> }).inFlight.has('timed-out')).toBe(true)
  })

  it('removes a settled entry after its callers have released it', () => {
    const guard = new StampedeGuard()
    const entry = {
      promise: Promise.resolve('value'),
      references: 0,
      settled: false,
      timedOut: false
    }
    const internals = guard as unknown as {
      activeTasks: number
      inFlight: Map<string, typeof entry>
      settleEntry: (key: string, value: typeof entry) => void
    }
    internals.activeTasks = 1
    internals.inFlight.set('settled', entry)

    internals.settleEntry('settled', entry)

    expect(internals.inFlight.has('settled')).toBe(false)
    expect(internals.activeTasks).toBe(0)
  })
})
