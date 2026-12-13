import { Readable, type Transform } from 'node:stream'
import { promisify } from 'node:util'
import { brotliCompress, createBrotliDecompress, createGunzip, gzip } from 'node:zlib'
import type { Cluster, Redis } from 'ioredis'
import { type ConditionalCacheDelete, captureConditionalDelete } from '../internal/ConditionalCacheDelete'
import {
  MATCH_REDIS_VALUE_LOCATION,
  PREPARE_ATOMIC_REDIS_VALUE,
  type PreparedRedisWrite,
  READ_FOR_SLIDING_TTL,
  type SlidingRead
} from '../internal/RedisTagIndexAuthority'
import { unwrapStoredValue } from '../internal/StoredValue'
import { JsonSerializer } from '../serialization/JsonSerializer'
import type { CacheLayer, CacheLayerEntryMutation, CacheLayerSetManyEntry, CacheSerializer } from '../types'

type CompressionAlgorithm = 'gzip' | 'brotli'

const BATCH_DELETE_SIZE = 500
const CLUSTER_BATCH_SIZE = 64
type RedisClient = Redis | Cluster
type RedisPrimary = Pick<Redis, 'dbsize' | 'ping' | 'scan'>

const DELETE_IF_UNCHANGED_SCRIPT = `
local current = redis.call("GET", KEYS[1])
if not current then return 1 end
if ARGV[1] ~= "1" or current ~= ARGV[2] then return 0 end
redis.call("DEL", KEYS[1])
return 1
`

// Compare the original binary payload, not a re-serialization of the decoded value.
const MUTATE_IF_UNCHANGED = `
local current = redis.call('GET', KEYS[1])
if current == false or current ~= ARGV[1] then return 0 end
if ARGV[2] == 'delete' then
  return redis.call('DEL', KEYS[1])
end
redis.call('SET', KEYS[1], ARGV[3], 'KEEPTTL')
return 1
`

const EXTEND_IF_UNCHANGED = `
local current = redis.call('GET', KEYS[1])
if not current or current ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`

const gzipAsync = promisify(gzip)
const brotliCompressAsync = promisify(brotliCompress)

interface RedisLayerOptions {
  /** Standalone, Sentinel-backed, or Cluster ioredis client. */
  client: RedisClient
  /** Default TTL in milliseconds for writes that do not provide an explicit TTL. */
  ttl?: number
  /** Layer name used for metrics and per-layer TTL maps. Defaults to `redis`. */
  name?: string
  /** Serializer or serializer chain used to encode values before storage. */
  serializer?: CacheSerializer | CacheSerializer[]
  /** Prefix prepended to every Redis key. */
  prefix?: string
  /** Allow `clear()` without a key prefix. Disabled by default to avoid deleting unrelated Redis keys. */
  allowUnprefixedClear?: boolean
  /** Redis SCAN count hint used when discovering keys. Defaults to 100. */
  scanCount?: number
  /** Optional compression algorithm applied to large serialized payloads. */
  compression?: CompressionAlgorithm
  /** Minimum serialized payload size in bytes before compression is attempted. Defaults to 1 KiB. */
  compressionThreshold?: number
  /**
   * Maximum number of bytes allowed after decompression.
   * Prevents decompression bomb attacks. Defaults to 64 MiB.
   */
  decompressionMaxBytes?: number
  /** Maximum compressed bytes accepted before decompression. Defaults to 4 MiB. */
  decompressionMaxInputBytes?: number
  /** Maximum allowed decompression expansion ratio. Defaults to 10 000. */
  decompressionMaxRatio?: number
  /**
   * Per-command timeout in milliseconds for Redis round-trips.
   * Slow commands reject so CacheStack can treat the layer as degraded.
   */
  commandTimeoutMs?: number
  /** Disconnect the Redis client when this layer is disposed. Disabled by default. */
  disconnectOnDispose?: boolean
}

/**
 * Redis-backed cache layer for shared cross-process cache state.
 */
export class RedisLayer implements CacheLayer {
  readonly name: string
  readonly defaultTtl?: number
  readonly isLocal = false

  private readonly client: RedisClient
  private readonly cluster?: Cluster
  private readonly serializers: CacheSerializer[]
  private readonly prefix: string
  private readonly allowUnprefixedClear: boolean
  private readonly scanCount: number
  private readonly compression?: CompressionAlgorithm
  private readonly compressionThreshold: number
  private readonly decompressionMaxBytes: number
  private readonly decompressionMaxInputBytes: number
  private readonly decompressionMaxRatio: number
  private readonly commandTimeoutMs: number | undefined
  private readonly disconnectOnDispose: boolean

  /**
   * Creates a Redis cache layer using an existing ioredis client.
   */
  constructor(options: RedisLayerOptions) {
    this.client = options.client
    if ('nodes' in this.client && typeof this.client.nodes === 'function') {
      this.cluster = this.client
      if (this.cluster.options.keyPrefix || this.cluster.options.redisOptions?.keyPrefix) {
        throw new Error('RedisLayer with ioredis.Cluster requires the layer prefix instead of ioredis keyPrefix.')
      }
    }
    this.defaultTtl = options.ttl
    this.name = options.name ?? 'redis'
    this.serializers = Array.isArray(options.serializer)
      ? options.serializer
      : [options.serializer ?? new JsonSerializer()]
    this.prefix = options.prefix ?? ''
    this.allowUnprefixedClear = options.allowUnprefixedClear ?? false
    this.scanCount = options.scanCount ?? 100
    this.compression = options.compression
    this.compressionThreshold = options.compressionThreshold ?? 1_024
    this.decompressionMaxBytes = options.decompressionMaxBytes ?? 64 * 1_024 * 1_024
    this.decompressionMaxInputBytes = options.decompressionMaxInputBytes ?? 4 * 1_024 * 1_024
    this.decompressionMaxRatio = options.decompressionMaxRatio ?? 10_000
    this.commandTimeoutMs = this.normalizeCommandTimeoutMs(options.commandTimeoutMs)
    this.disconnectOnDispose = options.disconnectOnDispose ?? false
  }

  /**
   * Reads and unwraps a fresh value from Redis.
   */
  async get<T>(key: string): Promise<T | null> {
    const payload = await this.getEntry(key)
    return unwrapStoredValue<T>(payload)
  }

  /**
   * Reads the raw stored value or envelope from Redis.
   */
  async getEntry<T = unknown>(key: string): Promise<T | null> {
    this.validateKey(key)
    const payload = await this.runCommand(`get(${this.displayKey(key)})`, () =>
      this.client.getBuffer(this.withPrefix(key))
    )
    if (payload === null) {
      return null
    }

    return this.deserializeOrDelete(key, payload)
  }

  async [READ_FOR_SLIDING_TTL](key: string): Promise<SlidingRead> {
    this.validateKey(key)
    const redisKey = this.withPrefix(key)
    const payload = await this.runCommand(`get(${this.displayKey(key)})`, () => this.client.getBuffer(redisKey))
    if (payload === null) return { stored: null }
    const stored = await this.deserializeOrDelete(key, payload, 'conditional-delete')
    if (stored === null) return { stored: null }
    return {
      stored,
      extend: async (stored, ttl) => {
        if (ttl === undefined || ttl <= 0) return
        const expiresAt = Date.now() + ttl
        const replacement = await this.encodePayload(this.primarySerializer().serialize(stored))
        const remaining = expiresAt - Date.now()
        if (remaining <= 0) return
        await this.runCommand(`extendIfUnchanged(${this.displayKey(key)})`, () =>
          this.client.eval(EXTEND_IF_UNCHANGED, 1, redisKey, payload, replacement, remaining)
        )
      }
    }
  }

  /** Applies a mutation only if the Redis payload still matches the snapshot. */
  async mutateEntryIfUnchanged(
    key: string,
    transform: (stored: unknown) => CacheLayerEntryMutation | Promise<CacheLayerEntryMutation>
  ): Promise<boolean> {
    this.validateKey(key)
    const redisKey = this.withPrefix(key)
    const payload = await this.runCommand(`get(${this.displayKey(key)})`, () => this.client.getBuffer(redisKey))
    if (payload === null) {
      return false
    }

    // Reading for comparison must not rewrite a fallback encoding or delete corrupt data.
    const stored = await this.deserializeOrDelete(key, payload, false)
    if (stored === null) {
      return false
    }

    const mutation = await transform(stored)
    if (!mutation) {
      return false
    }
    const replacement =
      mutation.kind === 'replace' ? await this.encodePayload(this.primarySerializer().serialize(mutation.value)) : ''
    const result = await this.runCommand(`mutateIfUnchanged(${this.displayKey(key)})`, () =>
      this.client.eval(MUTATE_IF_UNCHANGED, 1, redisKey, payload, mutation.kind, replacement)
    )
    return result === 1
  }

  /** Reads many raw entries, preserving the requested key order. */
  async getMany<T>(keys: string[]): Promise<Array<T | null>> {
    if (keys.length === 0) {
      return []
    }

    for (const key of keys) {
      this.validateKey(key)
    }

    if (this.cluster) {
      // Let ioredis route each command by slot, including retries on MOVED/ASK.
      return this.runClusterBatches(keys, (key) => this.getEntry<T>(key))
    }

    const pipeline = this.client.pipeline()
    for (const key of keys) {
      pipeline.getBuffer(this.withPrefix(key))
    }

    const results = await this.runCommand(`mget(${keys.length})`, () => pipeline.exec())
    if (results === null) {
      return keys.map(() => null)
    }

    return Promise.all(
      results.map(async (result, index) => {
        const [error, payload] = result
        if (error || payload === null || !this.isSerializablePayload(payload)) {
          return null
        }

        return this.deserializeOrDelete<T>(keys[index] ?? '', payload)
      })
    )
  }

  /** Writes a batch; not atomic across keys or slots. */
  async setMany(entries: CacheLayerSetManyEntry[]): Promise<void> {
    if (entries.length === 0) {
      return
    }

    for (const entry of entries) {
      this.validateKey(entry.key)
    }

    if (this.cluster) {
      const latestByKey = new Map(entries.map((entry) => [entry.key, entry]))
      // Match pipeline behavior: no explicit TTL in setMany means no expiry.
      await this.runClusterBatches([...latestByKey.values()], (entry) =>
        this.set(entry.key, entry.value, entry.ttl ?? 0)
      )
      return
    }

    const pipeline = this.client.pipeline()
    for (const entry of entries) {
      const serialized = this.primarySerializer().serialize(entry.value)
      const payload = await this.encodePayload(serialized)
      const normalizedKey = this.withPrefix(entry.key)
      if (entry.ttl && entry.ttl > 0) {
        pipeline.set(normalizedKey, payload as never, 'PX', entry.ttl)
      } else {
        pipeline.set(normalizedKey, payload as never)
      }
    }

    await this.runCommand(`mset(${entries.length})`, () => pipeline.exec())
  }

  async [PREPARE_ATOMIC_REDIS_VALUE](key: string, value: unknown, ttl = this.defaultTtl): Promise<PreparedRedisWrite> {
    this.validateKey(key)
    return {
      valueKey: this.withPrefix(key),
      payload: await this.encodePayload(this.primarySerializer().serialize(value)),
      ttl,
      runCommand: (operation, command) => this.runCommand(`${operation}(${this.displayKey(key)})`, command)
    }
  }

  /**
   * Stores a value in Redis using the provided TTL or layer default TTL.
   */
  async set(key: string, value: unknown, ttl = this.defaultTtl): Promise<void> {
    this.validateKey(key)
    const serialized = this.primarySerializer().serialize(value)
    const payload = await this.encodePayload(serialized)
    const normalizedKey = this.withPrefix(key)

    if (ttl && ttl > 0) {
      await this.runCommand(`set(${this.displayKey(key)})`, () =>
        this.client.set(normalizedKey, payload as never, 'PX', ttl)
      )
      return
    }

    await this.runCommand(`set(${this.displayKey(key)})`, () => this.client.set(normalizedKey, payload as never))
  }

  /**
   * Deletes a key from Redis.
   */
  async delete(key: string): Promise<void> {
    this.validateKey(key)
    await this.runCommand(`delete(${this.displayKey(key)})`, () => this.client.del(this.withPrefix(key)))
  }

  async [captureConditionalDelete](key: string): Promise<ConditionalCacheDelete> {
    this.validateKey(key)
    const normalizedKey = this.withPrefix(key)
    const payload = await this.runCommand(`get(${this.displayKey(key)})`, () => this.client.getBuffer(normalizedKey))
    return {
      existed: payload !== null,
      stored: payload === null ? null : await this.deserializeOrDelete(key, payload, false),
      deleteIfUnchanged: async () => {
        const result = await this.runCommand(`delete-if-unchanged(${this.displayKey(key)})`, () =>
          this.client.eval(DELETE_IF_UNCHANGED_SCRIPT, 1, normalizedKey, payload === null ? '0' : '1', payload ?? '')
        )
        return result === 1
      }
    }
  }

  /**
   * Deletes multiple keys from Redis in batches.
   */
  async deleteMany(keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return
    }
    for (const key of keys) {
      this.validateKey(key)
    }
    await this.deleteRawKeys(keys.map((key) => this.withPrefix(key)))
  }

  /**
   * Returns true when the key exists in Redis.
   */
  async has(key: string): Promise<boolean> {
    this.validateKey(key)
    const exists = await this.runCommand(`has(${this.displayKey(key)})`, () => this.client.exists(this.withPrefix(key)))
    return exists > 0
  }

  /**
   * Returns remaining Redis TTL in milliseconds, or null when absent or non-expiring.
   */
  async ttl(key: string): Promise<number | null> {
    this.validateKey(key)
    const remaining = await this.runCommand(`ttl(${this.displayKey(key)})`, () =>
      this.client.pttl(this.withPrefix(key))
    )
    // -2 = key does not exist, -1 = key exists but no TTL
    if (remaining < 0) {
      return null
    }
    return remaining
  }

  /**
   * Returns the number of keys under this layer's prefix.
   */
  async size(): Promise<number> {
    if (!this.prefix) {
      const sizes = await Promise.all(
        (await this.primaryClients()).map((client) => this.runCommand('dbsize()', () => client.dbsize()))
      )
      return sizes.reduce((total, count) => total + count, 0)
    }

    let count = 0
    for await (const keys of this.scanPages()) {
      count += keys.length
    }
    return count
  }

  /**
   * Runs a Redis ping command.
   */
  async ping(): Promise<boolean> {
    try {
      const replies = await Promise.all(
        (await this.primaryClients()).map((client) => this.runCommand('ping()', () => client.ping()))
      )
      return replies.every((reply) => reply === 'PONG')
    } catch {
      return false
    }
  }

  /**
   * Disconnects the Redis client when `disconnectOnDispose` is enabled.
   */
  async dispose(): Promise<void> {
    if (this.disconnectOnDispose) {
      this.client.disconnect()
    }
  }

  /**
   * Deletes all keys matching the layer's prefix in batches to avoid
   * loading millions of keys into memory at once.
   */
  async clear(): Promise<void> {
    if (!this.prefix && !this.allowUnprefixedClear) {
      throw new Error(
        'RedisLayer.clear() requires a prefix or allowUnprefixedClear=true to avoid deleting unrelated keys.'
      )
    }

    for await (const keys of this.scanPages()) {
      await this.deleteRawKeys(keys)
    }
  }

  /** Returns unique keys under this layer's prefix without the prefix included. */
  async keys(): Promise<string[]> {
    this.assertBulkKeyOwnership('keys')
    return [...(await this.scanKeys())].map((key) => key.slice(this.prefix.length))
  }

  /** Visits keys under this layer's prefix, one SCAN page at a time. */
  async forEachKey(visitor: (key: string) => void | Promise<void>): Promise<void> {
    this.assertBulkKeyOwnership('forEachKey')
    for await (const keys of this.scanPages()) {
      for (const key of keys) {
        await visitor(key.slice(this.prefix.length))
      }
    }
  }

  private async primaryClients(): Promise<RedisPrimary[]> {
    if (!this.cluster) {
      return [this.client]
    }

    const cluster = this.cluster
    if (cluster.status !== 'ready') {
      // Queues behind topology discovery (also initiates a lazy connection).
      await this.runCommand('cluster-ready()', () => cluster.ping())
    }
    const primaries = cluster.nodes('master')
    if (primaries.length === 0) {
      throw new Error('RedisLayer: Redis Cluster has no known primary nodes.')
    }
    return primaries
  }

  private async *scanPages(): AsyncGenerator<string[]> {
    // Redis MATCH is a glob; the layer prefix is always literal.
    const pattern = `${Array.from(this.prefix, (char) => ('\\*?[]'.includes(char) ? `\\${char}` : char)).join('')}*`
    for (const primary of await this.primaryClients()) {
      let cursor = '0'
      do {
        const [nextCursor, keys] = await this.runCommand(`scan("${pattern}")`, () =>
          primary.scan(cursor, 'MATCH', pattern, 'COUNT', this.scanCount)
        )
        cursor = nextCursor
        yield keys.filter((key) => key.startsWith(this.prefix))
      } while (cursor !== '0')
    }
  }

  private async scanKeys(): Promise<Set<string>> {
    const matches = new Set<string>()
    for await (const page of this.scanPages()) {
      for (const key of page) {
        matches.add(key)
      }
    }
    return matches
  }

  private async deleteRawKeys(keys: string[]): Promise<void> {
    if (this.cluster) {
      // A multi-key DEL would require all keys to share a hash slot.
      await this.runClusterBatches(keys, (key) =>
        this.runCommand(`delete(${this.displayKey(key)})`, () => this.client.del(key))
      )
      return
    }

    for (let i = 0; i < keys.length; i += BATCH_DELETE_SIZE) {
      const batch = keys.slice(i, i + BATCH_DELETE_SIZE)
      await this.runCommand(`deleteMany(${batch.length})`, () => this.client.del(...batch))
    }
  }

  private async runClusterBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = []
    for (let i = 0; i < items.length; i += CLUSTER_BATCH_SIZE) {
      results.push(...(await Promise.all(items.slice(i, i + CLUSTER_BATCH_SIZE).map(run))))
    }
    return results
  }

  [MATCH_REDIS_VALUE_LOCATION](client: object, prefix: string): boolean {
    return !this.cluster && this.client === client && this.prefix === prefix
  }

  private withPrefix(key: string): string {
    return `${this.prefix}${key}`
  }

  private validateKey(key: string): void {
    if (key.length === 0) {
      throw new Error('RedisLayer: key must not be empty.')
    }

    if (key.length > 1_024) {
      throw new Error(`RedisLayer: key length must be at most 1 024 characters (got ${key.length}).`)
    }

    if (/[\u0000-\u001F\u007F]/.test(key)) {
      throw new Error('RedisLayer: key contains unsupported control characters.')
    }

    if (/[\uD800-\uDFFF]/.test(key)) {
      throw new Error('RedisLayer: key contains unsupported surrogate code points.')
    }
  }

  private displayKey(key: string): string {
    return key.length > 64 ? `${key.slice(0, 64)}...` : key
  }

  private async deserializeOrDelete<T>(
    key: string,
    payload: string | Buffer,
    repair: boolean | 'conditional-delete' = true
  ): Promise<T | null> {
    let decodedPayload: string | Buffer
    try {
      decodedPayload = await this.decodePayload(payload)
    } catch {
      if (repair) {
        await this.deleteCorruptedKey(key, repair === 'conditional-delete' ? payload : undefined)
      }
      return null
    }

    for (const serializer of this.serializers) {
      try {
        const value = serializer.deserialize<T>(decodedPayload)
        if (repair === true && serializer !== this.primarySerializer()) {
          await this.rewriteWithPrimarySerializer(key, value, payload).catch(() => undefined)
        }
        return value
      } catch {
        // try next serializer
      }
    }

    if (repair) {
      await this.deleteCorruptedKey(key, repair === 'conditional-delete' ? payload : undefined)
    }
    return null
  }

  private async deleteCorruptedKey(key: string, expectedPayload?: string | Buffer): Promise<void> {
    try {
      const redisKey = this.withPrefix(key)
      await this.runCommand(`deleteCorrupted(${this.displayKey(key)})`, () =>
        expectedPayload === undefined
          ? this.client.del(redisKey)
          : this.client.eval(DELETE_IF_UNCHANGED_SCRIPT, 1, redisKey, '1', expectedPayload)
      )
    } catch (deleteError) {
      // Log but don't throw — the original deserialization failure is the primary issue.
      // The corrupted key will be retried on next access.
      const displayKey = key.length > 64 ? `${key.slice(0, 64)}...` : key
      console.warn(`[layercache] RedisLayer: failed to delete corrupted key "${displayKey}"`, deleteError)
    }
  }

  private async rewriteWithPrimarySerializer(
    key: string,
    value: unknown,
    sampledPayload: string | Buffer
  ): Promise<void> {
    const payload = await this.encodePayload(this.primarySerializer().serialize(value))
    await this.runCommand(`rewrite-if-unchanged(${this.displayKey(key)})`, () =>
      this.client.eval(MUTATE_IF_UNCHANGED, 1, this.withPrefix(key), sampledPayload, 'replace', payload)
    )
  }

  private primarySerializer(): CacheSerializer {
    const serializer = this.serializers[0]
    if (!serializer) {
      throw new Error('RedisLayer requires at least one serializer.')
    }
    return serializer
  }

  private isSerializablePayload(payload: unknown): payload is string | Buffer {
    return typeof payload === 'string' || Buffer.isBuffer(payload)
  }

  /**
   * Compresses the payload asynchronously if compression is enabled and the
   * payload exceeds the threshold. This avoids blocking the event loop.
   */
  private async encodePayload(payload: string | Buffer): Promise<string | Buffer> {
    if (!this.compression) {
      return payload
    }

    const source = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
    if (source.byteLength < this.compressionThreshold) {
      return payload
    }

    const header = Buffer.from(`LCZ1:${this.compression}:`)
    const compressed = this.compression === 'gzip' ? await gzipAsync(source) : await brotliCompressAsync(source)

    return Buffer.concat([header, compressed])
  }

  /**
   * Decompresses the payload asynchronously if a compression header is present.
   * Enforces a maximum decompressed size to prevent decompression bomb attacks.
   */
  private async decodePayload(payload: string | Buffer): Promise<string | Buffer> {
    if (!Buffer.isBuffer(payload)) {
      return payload
    }

    if (payload.subarray(0, 10).toString() === 'LCZ1:gzip:') {
      if (this.compression !== 'gzip') return payload
      return this.decompressWithLimit(createGunzip(), payload.subarray(10))
    }

    if (payload.subarray(0, 12).toString() === 'LCZ1:brotli:') {
      if (this.compression !== 'brotli') return payload
      return this.decompressWithLimit(createBrotliDecompress(), payload.subarray(12))
    }

    return payload
  }

  private async decompressWithLimit(decompressor: Transform, payload: Buffer): Promise<Buffer> {
    if (payload.byteLength > this.decompressionMaxInputBytes) {
      throw new Error(
        `Compressed payload (${payload.byteLength} bytes) exceeds decompressionMaxInputBytes limit (${this.decompressionMaxInputBytes} bytes).`
      )
    }
    return new Promise<Buffer>((resolve, reject) => {
      const source = Readable.from(payload)
      const chunks: Buffer[] = []
      let totalBytes = 0
      let settled = false

      const cleanup = (): void => {
        decompressor.removeAllListeners()
      }

      const fail = (error: Error): void => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        source.unpipe(decompressor)
        source.destroy()
        decompressor.destroy()
        reject(error)
      }

      decompressor.on('data', (chunk: Buffer | string) => {
        const normalized = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += normalized.byteLength
        const ratioLimit = Math.max(1, payload.byteLength) * this.decompressionMaxRatio
        if (totalBytes > this.decompressionMaxBytes || totalBytes > ratioLimit) {
          fail(
            new Error(`Decompressed payload (${totalBytes} bytes) exceeds configured output or expansion-ratio limits.`)
          )
          return
        }

        chunks.push(normalized)
      })

      decompressor.once('error', (error) => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        reject(error)
      })

      decompressor.once('end', () => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        resolve(Buffer.concat(chunks))
      })

      source.pipe(decompressor)
    })
  }

  private assertBulkKeyOwnership(operation: string): void {
    if (!this.prefix && !this.allowUnprefixedClear) {
      throw new Error(
        `RedisLayer.${operation}() requires a prefix or allowUnprefixedClear=true to avoid enumerating unrelated keys.`
      )
    }
  }

  private normalizeCommandTimeoutMs(value: number | undefined): number | undefined {
    if (value === undefined) {
      return undefined
    }

    if (!Number.isFinite(value) || value <= 0) {
      throw new Error('RedisLayer.commandTimeoutMs must be a positive number.')
    }

    return value
  }

  private async runCommand<T>(operation: string, command: () => Promise<T>): Promise<T> {
    const promise = command()
    if (!this.commandTimeoutMs) {
      return promise
    }

    let timer: ReturnType<typeof setTimeout> | undefined

    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`RedisLayer command ${operation} timed out after ${this.commandTimeoutMs}ms.`))
        }, this.commandTimeoutMs)
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) {
        clearTimeout(timer)
      }
    })
  }
}
