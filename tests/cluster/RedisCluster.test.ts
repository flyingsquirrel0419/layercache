import { randomUUID } from 'node:crypto'
import { Cluster, Redis } from 'ioredis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CacheStack,
  MemoryLayer,
  RedisFailureBackoffStore,
  RedisGenerationStore,
  RedisInvalidationBus,
  RedisLayer,
  RedisSingleFlightCoordinator
} from '../../src/index'

const endpoints = process.env.REDIS_CLUSTER_NODES?.split(',')
  .map((node) => node.trim())
  .filter(Boolean)
if (!endpoints?.length) {
  throw new Error('Set REDIS_CLUSTER_NODES to startup addresses for a disposable Redis Cluster.')
}

const clients: Array<Cluster | Redis> = []
const cleanups: Array<() => Promise<unknown>> = []

function connect(): Cluster {
  if (!endpoints?.length) throw new Error('Expected Redis Cluster startup nodes.')
  const client = new Cluster(endpoints, {
    lazyConnect: true,
    slotsRefreshTimeout: 2_000,
    retryDelayOnFailover: 100,
    retryDelayOnClusterDown: 100,
    clusterRetryStrategy: (times) => (times <= 5 ? 100 : null),
    redisOptions: { connectTimeout: 2_000 }
  })
  clients.push(client)
  return client
}

function makeLayer(cluster = connect(), prefix = `test:${randomUUID()}:[data]*:`) {
  const layer = new RedisLayer({ client: cluster, prefix, scanCount: 1, commandTimeoutMs: 5_000 })
  cleanups.push(() => layer.clear())
  return { cluster, layer, prefix }
}

afterEach(async () => {
  try {
    await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()))
  } finally {
    for (const client of clients.splice(0)) client.disconnect()
  }
})

describe('Redis Cluster cache storage', () => {
  it('routes bulk operations across primaries and discovers keys from a lazy client', async () => {
    const { cluster, layer, prefix } = makeLayer()
    await expect(layer.keys()).resolves.toEqual([])
    await expect(layer.ping()).resolves.toBe(true)
    const keys = Array.from({ length: 72 }, (_, i) => `user:${i}`)
    await layer.setMany(keys.map((key, i) => ({ key, value: i, ttl: 60_000 })))

    const primaries = cluster.nodes('master')
    expect(primaries).toHaveLength(3)
    const perPrimary = await Promise.all(
      primaries.map(async (node) => (await node.keys('test:*')).filter((key) => key.startsWith(prefix)).length)
    )
    expect(perPrimary.every((count) => count > 0 && count < keys.length)).toBe(true)
    expect(perPrimary.reduce((total, count) => total + count, 0)).toBe(keys.length)
    await expect(layer.keys()).resolves.toEqual(expect.arrayContaining(keys))
    await expect(layer.size()).resolves.toBe(keys.length)
    await expect(layer.getMany(['user:63', 'missing', 'user:0', 'user:63'])).resolves.toEqual([63, null, 0, 63])
    await expect(layer.ttl('user:63')).resolves.toBeGreaterThan(0)

    await layer.setMany([
      { key: 'duplicate', value: 1 },
      { key: 'duplicate', value: 2 }
    ])
    await expect(layer.get('duplicate')).resolves.toBe(2)
    await expect(layer.ttl('duplicate')).resolves.toBeNull()

    // Also covers deletions spanning batch boundaries and Redis hash slots.
    await layer.deleteMany(keys)
    await expect(layer.keys()).resolves.toEqual(['duplicate'])
  })

  it('supports read-through, backfill, and cross-primary prefix and pattern invalidation in CacheStack', async () => {
    const { cluster, layer, prefix } = makeLayer()
    const otherPrefix = prefix.replace('[data]*', 'd-shadow')
    const other = makeLayer(cluster, otherPrefix).layer
    const writer = new CacheStack([layer])
    const readerLayer = new MemoryLayer()
    const reader = new CacheStack([readerLayer, layer])
    try {
      await other.set('keep', 'outside')
      await expect(writer.get('fetch:1', async () => 'from-origin')).resolves.toBe('from-origin')
      await expect(reader.get('fetch:1')).resolves.toBe('from-origin')
      await expect(readerLayer.get('fetch:1')).resolves.toBe('from-origin')

      const entries = Array.from({ length: 18 }, (_, i) => ({
        key: i % 2 === 0 ? `prefix:${i}` : `pattern:${i}:end`,
        value: i
      }))
      await writer.mset(entries)
      await expect(reader.mget(entries.map(({ key }) => ({ key })))).resolves.toEqual(entries.map(({ value }) => value))

      // New stacks do not have the writer's local tag index, so discovery must scan Redis.
      const invalidator = new CacheStack([layer])
      try {
        await invalidator.invalidateByPrefix('prefix:')
        expect((await layer.keys()).some((key) => key.startsWith('prefix:'))).toBe(false)
        await invalidator.invalidateByPattern('pattern:*:end')
        await expect(layer.keys()).resolves.toEqual(['fetch:1'])
        await invalidator.clear()
        await expect(layer.size()).resolves.toBe(0)
        await expect(other.get('keep')).resolves.toBe('outside')
      } finally {
        await invalidator.disconnect()
      }
    } finally {
      await Promise.all([reader.disconnect(), writer.disconnect()])
    }
  })

  it('supports generation storage, single-key coordination, and regular Cluster pub/sub', async () => {
    const publisher = connect()
    const subscriber = connect()
    const prefix = `test:${randomUUID()}`
    const generationKey = `${prefix}:generation`
    const generation = new RedisGenerationStore({ client: publisher, key: generationKey })
    cleanups.push(() => publisher.del(generationKey))
    await expect(generation.getOrInitialize()).resolves.toBe(0)
    await expect(generation.bump()).resolves.toBe(1)

    const backoffKey = 'key:1'
    const backoffPrefix = `${prefix}:backoff`
    const publisherBackoff = new RedisFailureBackoffStore({ client: publisher, prefix: backoffPrefix })
    const subscriberBackoff = new RedisFailureBackoffStore({ client: subscriber, prefix: backoffPrefix })
    cleanups.push(() => publisherBackoff.clear(backoffKey))
    const attempt = await publisherBackoff.beginAttempt(backoffKey)
    if (!('token' in attempt)) throw new Error('Expected initial attempt token.')
    await publisherBackoff.recordFailure(backoffKey, attempt.token, 10_000)
    await expect(subscriberBackoff.retryAfterMs(backoffKey)).resolves.toBeGreaterThan(0)

    const coordinator = new RedisSingleFlightCoordinator({ client: publisher, prefix: `${prefix}:locks` })
    const options = { leaseMs: 1_000, waitTimeoutMs: 2_000, pollIntervalMs: 10 }
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const owner = coordinator.execute(
      'key:1',
      options,
      async () => {
        enter()
        await held
        return 'owner'
      },
      async () => 'not-owner'
    )
    try {
      await entered
      await expect(
        coordinator.execute(
          'key:1',
          options,
          async () => 'wrong',
          async () => 'waiter'
        )
      ).resolves.toBe('waiter')
    } finally {
      release()
      await expect(owner).resolves.toBe('owner')
    }

    const bus = new RedisInvalidationBus({
      publisher,
      subscriber,
      channel: `${prefix}:bus`,
      signingSecret: randomUUID()
    })
    const handler = vi.fn()
    const unsubscribe = await bus.subscribe(handler)
    const message = { scope: 'key', sourceId: 'writer', keys: ['key:1'], operation: 'delete' } as const
    try {
      await bus.publish({ ...message, keys: [...message.keys] })
      await vi.waitFor(() => expect(handler).toHaveBeenCalledWith(expect.objectContaining({ keys: ['key:1'] })))
    } finally {
      await unsubscribe()
    }
  })

  it.skipIf(process.env.REDIS_CLUSTER_TEST_TOPOLOGY !== '1')(
    'lets ioredis follow ASK while a slot migrates and route writes after the move',
    async () => {
      const { cluster, layer, prefix } = makeLayer()
      const key = 'reshard:1'
      const rawKey = prefix + key
      await layer.set(key, 'before')
      const primaries = cluster.nodes('master')
      const ownership = await Promise.all(
        primaries.map(async (node) => ({
          node,
          ownsKey: (await node.keys('test:*')).includes(rawKey)
        }))
      )
      const source = ownership.find(({ ownsKey }) => ownsKey)?.node
      const target = ownership.find(({ ownsKey }) => !ownsKey)?.node
      if (!source || !target || !target.options.host || !target.options.port) {
        throw new Error('Expected distinct source and destination primaries.')
      }
      const slot = await source.cluster('KEYSLOT', rawKey)
      const sourceId = await source.cluster('MYID')
      const targetId = await target.cluster('MYID')
      if (typeof slot !== 'number' || typeof sourceId !== 'string' || typeof targetId !== 'string') {
        throw new Error('Expected a cluster hash slot and primary IDs.')
      }

      await target.cluster('SETSLOT', slot, 'IMPORTING', sourceId)
      await source.cluster('SETSLOT', slot, 'MIGRATING', targetId)
      await source.migrate(target.options.host, target.options.port, rawKey, 0, 5_000)
      try {
        // The source now answers ASK; the Cluster client must send ASKING to the destination.
        await expect(layer.get(key)).resolves.toBe('before')
      } finally {
        for (const node of [target, source, ...primaries.filter((node) => node !== target && node !== source)]) {
          await node.cluster('SETSLOT', slot, 'NODE', targetId)
        }
      }
      await layer.set(key, 'after')
      expect(await target.keys('test:*')).toContain(rawKey)
      await expect(layer.get(key)).resolves.toBe('after')
    }
  )

  it.skipIf(process.env.REDIS_CLUSTER_TEST_TOPOLOGY !== '1')(
    'continues routing through ioredis after a fixture replica is promoted',
    async () => {
      const { cluster, layer, prefix } = makeLayer()
      const key = 'move:1'
      await layer.set(key, 'before')
      const primaries = cluster.nodes('master')
      let owner: (typeof primaries)[number] | undefined
      for (const primary of primaries) {
        // SCAN/KEYS are node-local; keyed GET on the wrong node would redirect.
        if ((await primary.keys('test:*')).includes(prefix + key)) {
          owner = primary
          break
        }
      }
      if (!owner) throw new Error('Expected the test key to reside on a primary.')
      const primaryBeforeFailover = owner
      const ownerId = await primaryBeforeFailover.cluster('MYID')
      // The data client can have a slot map from before replicas joined the
      // new fixture. Use the primary's view to choose the test control client.
      const replicaAddress = await vi.waitFor(
        async () => {
          const topology = await primaryBeforeFailover.cluster('NODES')
          if (typeof topology !== 'string') throw new Error('Expected CLUSTER NODES text.')
          const row = topology
            .split('\n')
            .map((line) => line.split(' '))
            .find((fields) => fields[3] === ownerId)
          const address = row?.[1]?.split('@')[0]
          if (!address?.startsWith('127.0.0.1:')) throw new Error('Expected a loopback fixture replica.')
          return address
        },
        { timeout: 6_000 }
      )
      const replica = new Redis(`redis://${replicaAddress}`, { connectTimeout: 2_000, maxRetriesPerRequest: 1 })
      clients.push(replica)
      await vi.waitFor(
        async () => {
          const identity = await replica.role()
          expect(identity[0]).toBe('slave')
          expect(identity[3]).toBe('connected')
        },
        { timeout: 8_000 }
      )
      await replica.cluster('FAILOVER')
      await vi.waitFor(
        async () => {
          const identity = await replica.role()
          expect(identity[0]).toBe('master')
        },
        { timeout: 8_000 }
      )
      await expect(layer.get(key)).resolves.toBe('before')
      await layer.set(key, 'after')
      await expect(layer.get(key)).resolves.toBe('after')
      // A new client discovers the promoted primary and enumerates the moved slot.
      const fresh = new RedisLayer({ client: connect(), prefix, commandTimeoutMs: 5_000 })
      await expect(fresh.keys()).resolves.toEqual([key])
    },
    30_000
  )
})
