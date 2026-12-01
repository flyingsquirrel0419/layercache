import { describe, expect, it, vi } from 'vitest'
import { CacheStack } from '../../src/CacheStack'
import { MemoryLayer } from '../../src/layers/MemoryLayer'
import type { CacheSingleFlightCoordinator } from '../../src/types'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function controlledCoordinator(): {
  coordinator: CacheSingleFlightCoordinator
  stop: () => void
  isActive: () => boolean
} {
  const controller = new AbortController()
  let held = false
  const stop = () => controller.abort()
  const isActive = () => held && !controller.signal.aborted
  return {
    stop,
    isActive,
    coordinator: {
      async execute(_key, _options, worker) {
        held = true
        try {
          return await worker({ isActive, signal: controller.signal })
        } finally {
          held = false
        }
      }
    }
  }
}

describe('distributed lease at the cache write boundary', () => {
  it.each(['stale result', undefined])(
    'does not overwrite a fresh entry after a queued %s loses its lease',
    async (value) => {
      const layer = new MemoryLayer()
      const startFreshWrite = deferred()
      const finishFreshWrite = deferred()
      const fetchStarted = deferred()
      const finishFetch = deferred()
      const originalSet = layer.set.bind(layer)
      const set = vi.spyOn(layer, 'set').mockImplementationOnce(async (...args) => {
        startFreshWrite.resolve()
        await finishFreshWrite.promise
        await originalSet(...args)
      })
      const lease = controlledCoordinator()
      const cache = new CacheStack([layer], {
        singleFlightCoordinator: lease.coordinator,
        negativeTtl: 60_000
      })
      const fetch = cache.get('key', async () => {
        fetchStarted.resolve()
        await finishFetch.promise
        return value
      })

      try {
        await fetchStarted.promise
        const freshWrite = cache.set('key', 'fresh')
        await startFreshWrite.promise
        finishFetch.resolve()
        // Let the old fetch reach the per-key write queue behind the gated set.
        await new Promise<void>((resolve) => setImmediate(resolve))
        lease.stop()
        finishFreshWrite.resolve()

        await freshWrite
        await expect(fetch).resolves.toBe(value)
        expect(set).toHaveBeenCalledTimes(1)
        await expect(cache.get('key')).resolves.toBe('fresh')
      } finally {
        finishFetch.resolve()
        finishFreshWrite.resolve()
        await fetch.catch(() => undefined)
        await cache.disconnect()
      }
    }
  )

  it('commits a leased fetch to remote layers before releasing ownership even with write-behind configured', async () => {
    const remote = new MemoryLayer({ name: 'remote' })
    Object.defineProperty(remote, 'isLocal', { value: false })
    const lease = controlledCoordinator()
    const originalSet = remote.set.bind(remote)
    const set = vi.spyOn(remote, 'set').mockImplementation(async (...args) => {
      expect(lease.isActive()).toBe(true)
      return originalSet(...args)
    })
    const cache = new CacheStack([remote], {
      singleFlightCoordinator: lease.coordinator,
      writeStrategy: 'write-behind',
      writeBehind: { batchSize: 10, flushIntervalMs: 60_000 }
    })

    try {
      await expect(cache.get('key', async () => 'fresh')).resolves.toBe('fresh')
      expect(set).toHaveBeenCalledTimes(1)
      await expect(remote.get('key')).resolves.toBe('fresh')
      expect(lease.isActive()).toBe(false)
    } finally {
      await cache.disconnect()
    }
  })
})
