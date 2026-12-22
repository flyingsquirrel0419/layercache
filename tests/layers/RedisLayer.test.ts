import { Transform } from 'node:stream'
import type { Cluster, Redis } from 'ioredis'
import { describe, expect, it, vi } from 'vitest'
import { RedisLayer } from '../../src/layers/RedisLayer'
import { JsonSerializer } from '../../src/serialization/JsonSerializer'
import { MsgpackSerializer } from '../../src/serialization/MsgpackSerializer'
import { createTestRedis, realRedisTest } from '../helpers/test-redis'

describe('RedisLayer Cluster client checks', () => {
  it('rejects an ioredis keyPrefix that would disagree with cluster-wide scans', () => {
    const client = { nodes: vi.fn(), options: { keyPrefix: 'client:' } } as unknown as Cluster
    expect(() => new RedisLayer({ client, prefix: 'layer:' })).toThrow(/layer prefix instead of ioredis keyPrefix/)
  })

  it('routes batches as single-key commands and scans each primary with literal prefix ownership', async () => {
    const values = new Map<string, Buffer>()
    const prefix = 'audit:[tenant]*:'
    const first = {
      ping: vi.fn(async () => 'PONG'),
      scan: vi
        .fn()
        .mockResolvedValueOnce(['1', [`${prefix}a`, 'other:1']])
        .mockResolvedValueOnce(['0', [`${prefix}a`]])
    }
    const second = { ping: vi.fn(async () => 'PONG'), scan: vi.fn().mockResolvedValue(['0', [`${prefix}b`]]) }
    const fake = {
      status: 'wait',
      options: {},
      ping: vi.fn(async () => 'PONG'),
      nodes: vi.fn(() => [first, second]),
      set: vi.fn(async (key: string, data: string | Buffer) => values.set(key, Buffer.from(data))),
      getBuffer: vi.fn(async (key: string) => values.get(key) ?? null),
      del: vi.fn(async (key: string) => Number(values.delete(key)))
    }
    const layer = new RedisLayer({ client: fake as unknown as Cluster, prefix, ttl: 60_000 })
    await layer.setMany([
      { key: 'a', value: 'old' },
      { key: 'a', value: 'latest', ttl: 2_000 },
      { key: 'b', value: 2 }
    ])
    expect(fake.set.mock.calls).toEqual([
      [`${prefix}a`, '"latest"', 'PX', 2_000],
      [`${prefix}b`, '2']
    ])
    await expect(layer.getMany(['b', 'missing', 'a', 'b'])).resolves.toEqual([2, null, 'latest', 2])
    await expect(layer.keys()).resolves.toEqual(['a', 'b'])
    expect(fake.ping).toHaveBeenCalledOnce()
    expect(fake.nodes).toHaveBeenCalledWith('master')
    expect(first.scan).toHaveBeenLastCalledWith('1', 'MATCH', expect.any(String), 'COUNT', 100)
    await layer.deleteMany(['b', 'a'])
    expect(fake.del.mock.calls).toEqual([[`${prefix}b`], [`${prefix}a`]])
    expect(values.size).toBe(0)
  })

  it('totals primary key counts and fails the health check if a known primary is unreachable', async () => {
    const good = { dbsize: vi.fn(async () => 3), ping: vi.fn(async () => 'PONG') }
    const bad = {
      dbsize: vi.fn(async () => 4),
      ping: vi.fn(async () => {
        throw new Error('offline')
      })
    }
    const client = { nodes: () => [good, bad], status: 'ready', options: {} } as unknown as Cluster
    const layer = new RedisLayer({ client })
    await expect(layer.size()).resolves.toBe(7)
    await expect(layer.ping()).resolves.toBe(false)
    expect(good.ping).toHaveBeenCalledOnce()
    expect(bad.ping).toHaveBeenCalledOnce()
  })

  it('does not report success or an empty keyspace when no cluster primary is known', async () => {
    const client = { nodes: vi.fn(() => []), status: 'ready', options: {} } as unknown as Cluster
    const layer = new RedisLayer({ client, prefix: 'layer:' })
    await expect(layer.keys()).rejects.toThrow(/no known primary/)
    await expect(layer.ping()).resolves.toBe(false)
  })
})

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

class EchoTransform extends Transform {
  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null, data?: Buffer) => void
  ) {
    callback(null, chunk)
  }
}

class ErrorTransform extends Transform {
  override _transform(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    callback(new Error('boom'))
  }
}

describe('RedisLayer', () => {
  it('round-trips json values', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client, ttl: 60_000 })

    await layer.set('user:1', { id: 1, name: 'Alice' })

    await expect(layer.get('user:1')).resolves.toEqual({ id: 1, name: 'Alice' })
  })

  it('keeps result positions when a Redis pipeline has no results', async () => {
    const pipeline = { getBuffer: vi.fn(), exec: vi.fn(async () => null) }
    const fake = { pipeline: () => pipeline } as unknown as Redis
    const layer = new RedisLayer({ client: fake, prefix: 'test:' })
    await expect(layer.getMany(['a', 'b'])).resolves.toEqual([null, null])
    expect(pipeline.getBuffer.mock.calls).toEqual([['test:a'], ['test:b']])
  })

  it('supports empty bulk operations and unprefixed dbsize counting', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client, allowUnprefixedClear: true })

    await expect(layer.getMany([])).resolves.toEqual([])
    await expect(layer.setMany([])).resolves.toBeUndefined()
    await expect(layer.deleteMany([])).resolves.toBeUndefined()

    await layer.set('a', 1)
    await layer.set('b', 2)
    await expect(layer.size()).resolves.toBe(await client.dbsize())
  })

  it('supports alternate serializers', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client, serializer: new MsgpackSerializer() })

    await layer.set('numbers', [1, 2, 3])

    await expect(layer.get('numbers')).resolves.toEqual([1, 2, 3])
  })

  it('supports bulk set/get, key iteration, and ttl/has semantics', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client, prefix: 'cache:' })

    await layer.setMany([
      { key: 'a', value: 1, ttl: 10_000 },
      { key: 'b', value: 2 }
    ])

    await expect(layer.getMany(['a', 'b'])).resolves.toEqual([1, 2])
    await expect(layer.has('a')).resolves.toBe(true)
    await expect(layer.ttl('a')).resolves.toBeGreaterThan(0)
    await expect(layer.ttl('b')).resolves.toBeNull()
    await expect(layer.ttl('missing')).resolves.toBeNull()

    const keys = await layer.keys()
    expect(keys.sort()).toEqual(['a', 'b'])

    const visited: string[] = []
    await layer.forEachKey(async (key) => {
      visited.push(key)
    })
    expect(visited.sort()).toEqual(['a', 'b'])
  })

  it('treats deserialization failures as cache misses and removes the corrupted key', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client, serializer: new MsgpackSerializer() })

    await client.set('broken', 'not-msgpack')

    await expect(layer.get('broken')).resolves.toBeNull()
    await expect(client.get('broken')).resolves.toBeNull()
  })

  it('treats pipeline command errors and corrupted payloads as cache misses in bulk reads', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client, serializer: new MsgpackSerializer() })

    await layer.set('good', { ok: true })
    await client.set('broken', 'not-msgpack')
    await client.lpush('wrongtype', 'value')

    await expect(layer.getMany(['good', 'broken', 'wrongtype'])).resolves.toEqual([{ ok: true }, null, null])
    await expect(client.get('broken')).resolves.toBeNull()
  })

  it('refuses to clear an unprefixed redis namespace unless explicitly allowed', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client })

    await layer.set('user:1', { id: 1 })

    await expect(layer.clear()).rejects.toThrow(/requires a prefix or allowUnprefixedClear=true/i)
    await expect(layer.get('user:1')).resolves.toEqual({ id: 1 })
  })

  it('refuses unprefixed key discovery unless bulk ownership is explicitly allowed', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client })

    await expect(layer.keys()).rejects.toThrow(/requires a prefix or allowUnprefixedClear=true/i)
    await expect(layer.forEachKey(async () => undefined)).rejects.toThrow(
      /requires a prefix or allowUnprefixedClear=true/i
    )
  })

  it('does not auto-decompress marked values when compression is disabled', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client })
    const marked = Buffer.concat([Buffer.from('LCZ1:gzip:'), Buffer.from('untrusted')])

    await expect(
      (layer as { decodePayload: (payload: Buffer) => Promise<string | Buffer> }).decodePayload(marked)
    ).resolves.toEqual(marked)
  })

  it('clears prefixed keys without touching other redis data', async () => {
    const client = createTestRedis()
    const prefixedLayer = new RedisLayer({ client, prefix: 'cache:' })
    const otherLayer = new RedisLayer({ client, prefix: 'other:' })

    await prefixedLayer.set('user:1', { id: 1 })
    await otherLayer.set('user:1', { id: 2 })

    await prefixedLayer.clear()

    await expect(prefixedLayer.get('user:1')).resolves.toBeNull()
    await expect(otherLayer.get('user:1')).resolves.toEqual({ id: 2 })
  })

  it('counts prefixed keys without materializing the full key list', async () => {
    const client = createTestRedis()
    const prefixedLayer = new RedisLayer({ client, prefix: 'cache:' })
    const otherLayer = new RedisLayer({ client, prefix: 'other:' })

    await prefixedLayer.set('user:1', { id: 1 })
    await prefixedLayer.set('user:2', { id: 2 })
    await otherLayer.set('user:1', { id: 3 })

    await expect(prefixedLayer.size()).resolves.toBe(2)
    await expect(otherLayer.size()).resolves.toBe(1)
  })

  realRedisTest.it('migrates fallback serialization without changing the existing expiry', async () => {
    const client = createTestRedis()
    const json = new JsonSerializer()
    const msgpack = new MsgpackSerializer()
    const layer = new RedisLayer({ client, serializer: [msgpack, json] })

    await client.set('legacy', json.serialize({ legacy: true }) as string, 'PX', 60_000)
    const before = Number(await client.pexpiretime('legacy'))

    await expect(layer.get('legacy')).resolves.toEqual({ legacy: true })

    const raw = await client.getBuffer('legacy')
    expect(raw).not.toBeNull()
    expect(() => msgpack.deserialize(raw as Buffer)).not.toThrow()
    expect(Number(await client.pexpiretime('legacy'))).toBe(before)
  })

  it.each(['missing', 'replaced'] as const)(
    'does not restore a %s value during serializer migration',
    async (state) => {
      const client = createTestRedis()
      const writer = client.duplicate()
      const json = new JsonSerializer()
      const msgpack = new MsgpackSerializer()
      const key = `serializer-race:${state}`
      const layer = new RedisLayer({ client, serializer: [msgpack, json] })
      const oldValue = { old: true }
      const replacement = json.serialize({ replacement: true }) as string
      await client.set(key, json.serialize(oldValue) as string, 'PX', 60_000)
      const get = client.getBuffer.bind(client)
      vi.spyOn(client, 'getBuffer').mockImplementationOnce(async (name) => {
        const payload = await get(name)
        if (state === 'missing') await writer.del(name)
        else await writer.set(name, replacement, 'PX', 30_000)
        return payload
      })
      await expect(layer.get(key)).resolves.toEqual(oldValue)
      await expect(writer.get(key)).resolves.toBe(state === 'missing' ? null : replacement)
    }
  )

  it('returns the fallback-decoded value when in-place migration is unavailable', async () => {
    const client = createTestRedis()
    const json = new JsonSerializer()
    const layer = new RedisLayer({ client, serializer: [new MsgpackSerializer(), json] })
    const key = 'no-eval-migration'
    const raw = json.serialize({ legacy: true }) as string
    await client.set(key, raw)
    vi.spyOn(client, 'eval').mockRejectedValueOnce(new Error('NOPERM'))
    await expect(layer.get(key)).resolves.toEqual({ legacy: true })
    await expect(client.get(key)).resolves.toBe(raw)
  })

  it('treats oversized decompressed payloads as cache misses and removes the key', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({
      client,
      compression: 'gzip',
      compressionThreshold: 1,
      decompressionMaxBytes: 64
    })

    await layer.set('compressed-bomb', 'x'.repeat(2_048))

    await expect(layer.get('compressed-bomb')).resolves.toBeNull()
    await expect(client.getBuffer('compressed-bomb')).resolves.toBeNull()
  })

  it('supports brotli compression and deleteMany on prefixed keys', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({
      client,
      prefix: 'brotli:',
      compression: 'brotli',
      compressionThreshold: 1
    })

    await layer.set('a', 'x'.repeat(2048))
    await layer.set('b', 'y'.repeat(2048))
    await expect(layer.get('a')).resolves.toBe('x'.repeat(2048))

    await layer.deleteMany(['a', 'b'])
    await expect(layer.get('a')).resolves.toBeNull()
    await expect(layer.get('b')).resolves.toBeNull()
  })

  it('pings redis health and optionally disconnects on dispose', async () => {
    const client = createTestRedis()
    const disconnect = vi.spyOn(client, 'disconnect')
    const layer = new RedisLayer({ client, disconnectOnDispose: true })

    await expect(layer.ping()).resolves.toBe(true)
    await layer.dispose()
    expect(disconnect).toHaveBeenCalled()
  })

  it('returns false when ping throws', async () => {
    const client = {
      ping: vi.fn(async () => {
        throw new Error('offline')
      }),
      disconnect: vi.fn()
    } as unknown as Redis

    const layer = new RedisLayer({ client })
    await expect(layer.ping()).resolves.toBe(false)
  })

  it('fails slow commands when commandTimeoutMs is configured', async () => {
    const client = {
      getBuffer: vi.fn(async () => {
        await sleep(40)
        return Buffer.from(JSON.stringify({ ok: true }))
      }),
      disconnect: vi.fn()
    } as unknown as Redis

    const layer = new RedisLayer({ client, commandTimeoutMs: 10 })

    await expect(layer.get('slow')).rejects.toThrow(/timed out after 10ms/i)
  })

  it('rejects invalid commandTimeoutMs values', () => {
    const client = createTestRedis()

    expect(() => new RedisLayer({ client, commandTimeoutMs: 0 })).toThrow(/positive number/i)
    expect(() => new RedisLayer({ client, commandTimeoutMs: Number.NaN })).toThrow(/positive number/i)
  })

  it('can clear unprefixed keys when explicitly allowed', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client, allowUnprefixedClear: true })

    await layer.set('user:1', { id: 1 })
    await layer.clear()

    await expect(layer.get('user:1')).resolves.toBeNull()
  })

  it('covers serializer, rewrite, and decompression helper branches', async () => {
    const client = createTestRedis()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const layer = new RedisLayer({
      client,
      compression: 'gzip',
      compressionThreshold: 1_000
    })

    await expect(
      (
        layer as {
          encodePayload: (payload: string | Buffer) => Promise<string | Buffer>
        }
      ).encodePayload('small')
    ).resolves.toBe('small')
    await expect(
      (
        layer as {
          decodePayload: (payload: string | Buffer) => Promise<string | Buffer>
        }
      ).decodePayload('plain')
    ).resolves.toBe('plain')
    await expect(
      (
        layer as {
          decodePayload: (payload: string | Buffer) => Promise<string | Buffer>
        }
      ).decodePayload(Buffer.from('not-compressed'))
    ).resolves.toEqual(Buffer.from('not-compressed'))

    const raw = new JsonSerializer().serialize({ ok: true }) as string
    await client.set('rewrite:key', raw, 'PX', 60_000)
    const evalSpy = vi.spyOn(client, 'eval')
    await (
      layer as {
        rewriteWithPrimarySerializer: (key: string, value: unknown, sampled: string) => Promise<void>
      }
    ).rewriteWithPrimarySerializer('rewrite:key', { ok: true }, raw)
    expect(evalSpy).toHaveBeenCalled()
    expect(evalSpy).toHaveBeenCalledWith(expect.any(String), 1, 'rewrite:key', raw, 'replace', raw)

    const delSpy = vi.spyOn(client, 'del').mockRejectedValueOnce(new Error('cannot delete'))
    await (
      layer as {
        deleteCorruptedKey: (key: string) => Promise<void>
      }
    ).deleteCorruptedKey('broken')
    expect(delSpy).toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalled()

    const emptySerializerLayer = new RedisLayer({ client, serializer: [new JsonSerializer()] })
    ;(emptySerializerLayer as { serializers: unknown[] }).serializers = []
    expect(() => (emptySerializerLayer as { primarySerializer: () => unknown }).primarySerializer()).toThrow(
      /at least one serializer/i
    )

    warnSpy.mockRestore()
  })

  it('handles decompressor end and error events in the limit helper', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({
      client,
      decompressionMaxBytes: 16
    })

    await expect(
      (
        layer as unknown as {
          decompressWithLimit: (decompressor: Transform, payload: Buffer) => Promise<Buffer>
        }
      ).decompressWithLimit(new EchoTransform(), Buffer.from('payload'))
    ).resolves.toEqual(Buffer.from('payload'))

    await expect(
      (
        layer as unknown as {
          decompressWithLimit: (decompressor: Transform, payload: Buffer) => Promise<Buffer>
        }
      ).decompressWithLimit(new ErrorTransform(), Buffer.from('payload'))
    ).rejects.toThrow('boom')
  })

  describe('key validation', () => {
    it('rejects empty keys in single operations', async () => {
      const client = createTestRedis()
      const layer = new RedisLayer({ client })
      await expect(layer.get('')).rejects.toThrow(/must not be empty/)
      await expect(layer.set('', 'x')).rejects.toThrow(/must not be empty/)
      await expect(layer.delete('')).rejects.toThrow(/must not be empty/)
      await expect(layer.has('')).rejects.toThrow(/must not be empty/)
      await expect(layer.ttl('')).rejects.toThrow(/must not be empty/)
    })

    it('rejects keys exceeding 1024 characters in single operations', async () => {
      const client = createTestRedis()
      const layer = new RedisLayer({ client })
      const longKey = 'x'.repeat(1_025)
      await expect(layer.get(longKey)).rejects.toThrow(/at most 1 024/)
      await expect(layer.set(longKey, 'x')).rejects.toThrow(/at most 1 024/)
    })

    it('rejects keys with control characters in single operations', async () => {
      const client = createTestRedis()
      const layer = new RedisLayer({ client })
      await expect(layer.get('bad\x00key')).rejects.toThrow(/control characters/)
      await expect(layer.set('bad\x01key', 'x')).rejects.toThrow(/control characters/)
    })

    it('rejects empty keys in getMany', async () => {
      const client = createTestRedis()
      const layer = new RedisLayer({ client })
      await expect(layer.getMany(['valid', ''])).rejects.toThrow(/must not be empty/)
    })

    it('rejects keys exceeding 1024 characters in setMany', async () => {
      const client = createTestRedis()
      const layer = new RedisLayer({ client })
      await expect(layer.setMany([{ key: 'x'.repeat(1_025), value: 1 }])).rejects.toThrow(/at most 1 024/)
    })

    it('rejects keys with control characters in deleteMany', async () => {
      const client = createTestRedis()
      const layer = new RedisLayer({ client })
      await expect(layer.deleteMany(['bad\x00key'])).rejects.toThrow(/control characters/)
    })

    it('accepts valid keys in batch operations', async () => {
      const client = createTestRedis()
      const layer = new RedisLayer({ client, ttl: 60_000 })
      await layer.setMany([
        { key: 'a', value: 1, ttl: 10_000 },
        { key: 'b', value: 2 }
      ])
      await expect(layer.getMany(['a', 'b'])).resolves.toEqual([1, 2])
      await expect(layer.deleteMany(['a'])).resolves.toBeUndefined()
    })
  })

  realRedisTest.it('respects TTL expiration', async () => {
    const client = createTestRedis()
    const layer = new RedisLayer({ client, prefix: 'layer:', ttl: 60_000 })

    await layer.set('expiring', 'gone-soon', 100)
    await expect(layer.get('expiring')).resolves.toBe('gone-soon')

    await sleep(1_100)

    await expect(layer.get('expiring')).resolves.toBeNull()
  })
})
