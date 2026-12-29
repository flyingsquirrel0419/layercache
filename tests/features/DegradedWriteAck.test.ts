import { describe, expect, it, vi } from 'vitest'
import { type CacheLayer, CacheStack } from '../../src'

function layer(name: string, rejects: (key: string) => boolean): CacheLayer {
  const values = new Map<string, unknown>()
  return {
    name,
    get: async (key) => values.get(key) ?? null,
    set: vi.fn(async (key, value) => {
      if (rejects(key)) throw new Error('unavailable')
      values.set(key, value)
    }),
    delete: async (key) => {
      values.delete(key)
    },
    clear: async () => {
      values.clear()
    }
  }
}

describe.each(['strict', 'best-effort'] as const)('degraded writes (%s)', (writePolicy) => {
  it.each(['set', 'mset'] as const)('rejects zero acknowledged %s writes and cooldown skips', async (operation) => {
    const layers = [layer('a', () => true), layer('b', () => true)]
    const cache = new CacheStack(layers, { writePolicy, gracefulDegradation: { retryAfterMs: 10000 } })
    const set = vi.fn()
    cache.on('set', set)
    const write = (key: string) => (operation === 'set' ? cache.set(key, 1) : cache.mset([{ key, value: 1 }]))
    await expect(write('a')).rejects.toThrow()
    await expect(write('b')).rejects.toThrow()
    expect(cache.getMetrics().sets).toBe(0)
    expect(cache.getMetrics().writeFailures).toBeGreaterThan(0)
    expect(set).not.toHaveBeenCalled()
    for (const l of layers) {
      expect(l.set).toHaveBeenCalledTimes(1)
      expect(await l.get('a')).toBeNull()
      expect(await l.get('b')).toBeNull()
    }
  })

  it('accounts only acknowledged entries in a partially successful batch', async () => {
    const l = layer('a', (key) => key === 'b')
    const cache = new CacheStack([l], { writePolicy, gracefulDegradation: true })
    const set = vi.fn()
    cache.on('set', set)
    await cache.mset([
      { key: 'a', value: 1 },
      { key: 'b', value: 2 }
    ])
    expect(await l.get('a')).not.toBeNull()
    expect(await l.get('b')).toBeNull()
    expect(cache.getMetrics().sets).toBe(1)
    expect(set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: 'a' }))
  })

  it.each(['set', 'mset'] as const)('accepts %s when one layer stays healthy during cooldown', async (operation) => {
    const healthy = layer('healthy', () => false)
    const cache = new CacheStack([layer('failed', () => true), healthy], { writePolicy, gracefulDegradation: true })
    const write = (key: string) => (operation === 'set' ? cache.set(key, 1) : cache.mset([{ key, value: 1 }]))
    await expect(write('first')).resolves.toBeUndefined()
    await expect(write('second')).resolves.toBeUndefined()
    expect(await healthy.get('first')).not.toBeNull()
    expect(await healthy.get('second')).not.toBeNull()
    expect(cache.getMetrics().sets).toBe(2)
  })

  it.each(['set', 'mset'] as const)('preserves accepted write-behind %s until flush', async (operation) => {
    const remote = { ...layer('remote', () => false), isLocal: false }
    const cache = new CacheStack([remote], {
      writePolicy,
      gracefulDegradation: true,
      writeStrategy: 'write-behind',
      writeBehind: { batchSize: 100, flushIntervalMs: 60000 }
    })
    try {
      if (operation === 'set') await cache.set('queued', 1)
      else await cache.mset([{ key: 'queued', value: 1 }])
      expect(cache.getMetrics().sets).toBe(1)
      expect(await remote.get('queued')).toBeNull()
    } finally {
      await cache.disconnect()
    }
    expect(await remote.get('queued')).not.toBeNull()
  })

  it('returns the origin value without a phantom cache write', async () => {
    const cache = new CacheStack([layer('a', () => true)], { writePolicy, gracefulDegradation: true })
    const set = vi.fn()
    cache.on('set', set)
    await expect(cache.get('origin', async () => 42)).resolves.toBe(42)
    expect(cache.getMetrics().sets).toBe(0)
    expect(set).not.toHaveBeenCalled()
  })
})
