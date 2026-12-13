import type Redis from 'ioredis'
import {
  type AtomicRedisWriter,
  CLEAN_UP_CACHE_MISS,
  CONNECT_ATOMIC_REDIS_WRITER,
  type KnownRedisLayer,
  PREPARE_ATOMIC_REDIS_VALUE,
  REMOVE_AFTER_CACHE_DELETE,
  VALIDATE_REDIS_TAG_INDEX_AUTHORITY,
  matchesRedisValueLocation
} from '../internal/RedisTagIndexAuthority'
import type { CacheLayer, CacheLogger, CacheStackOptions, CacheTagIndex } from '../types'
import { PatternMatcher } from './PatternMatcher'
import { WRITE_VALUE_AND_TAGS } from './RedisAtomicValueWrite'

const DEFAULT_KNOWN_KEYS_SHARDS = 16
const MAX_TRANSITION_SHARDS = 65_536
const MAX_MEMBERSHIP_ATTEMPTS = 8

// The client supplies the entire key list, including forward sets from its
// previous read. Compare that snapshot before changing any Redis keys.
const REPLACE_MEMBERSHIPS = `
local key = ARGV[1]
local remove = ARGV[2] == '1'
local previousCount = tonumber(ARGV[3])
local reverseKey = KEYS[1]
local current = redis.call('SMEMBERS', reverseKey)
if #current ~= previousCount then return 0 end
local expected = {}
for i = 1, previousCount do expected[ARGV[i + 3]] = true end
for i = 1, #current do
  if not expected[current[i]] then return 0 end
end

-- Redis scripts do not roll back a failed command. Check the types before
-- mutating so an accidentally reused prefix does not leave a partial update.
for i = 2, #KEYS do
  -- Redis 7.0 can abort the whole script on an ACL denial, even with pcall.
  -- Detect denial before invoking TYPE, while no writes have been attempted.
  if redis.acl_check_cmd and not redis.acl_check_cmd('TYPE', KEYS[i]) then return -2 end
  local reply = redis.pcall('TYPE', KEYS[i])
  if type(reply) == 'table' and reply.err then
    if string.find(reply.err, 'ACL', 1, true) or string.find(reply.err, 'NOPERM', 1, true) then return -2 end
    return redis.error_reply(reply.err)
  end
  local kind = type(reply) == 'table' and reply.ok or reply
  if kind ~= 'none' and kind ~= 'set' then
    return -1
  end
end

local retained = {}
for i = previousCount + 1, #ARGV - 3 do retained[ARGV[i + 3]] = true end

if redis.acl_check_cmd then
  if not redis.acl_check_cmd('DEL', reverseKey) then
    return redis.error_reply('NOPERM RedisTagIndex requires DEL on reverse keys.')
  end
  for i = previousCount + 1, #ARGV - 3 do
    if not redis.acl_check_cmd('SADD', KEYS[i + 3], key) or
       not redis.acl_check_cmd('SADD', reverseKey, ARGV[i + 3]) then
      return redis.error_reply('NOPERM RedisTagIndex requires SADD on tag sets.')
    end
  end
  for i = 1, previousCount do
    if not retained[ARGV[i + 3]] and not redis.acl_check_cmd('SREM', KEYS[i + 3], key) then
      return redis.error_reply('NOPERM RedisTagIndex requires SREM on forward tag sets.')
    end
  end
  if remove then
    if not redis.acl_check_cmd('SREM', KEYS[2], key) or not redis.acl_check_cmd('SREM', KEYS[3], key) then
      return redis.error_reply('NOPERM RedisTagIndex requires SREM on known-key sets.')
    end
  elseif not redis.acl_check_cmd('SADD', KEYS[2], key) then
    return redis.error_reply('NOPERM RedisTagIndex requires SADD on known-key sets.')
  end
end

-- Rebuild reverse tags under the same atomic script. Older scoped ACLs
-- allow DEL and SADD here but reserve SREM for forward and known sets.
redis.call('DEL', reverseKey)
for i = previousCount + 1, #ARGV - 3 do
  redis.call('SADD', KEYS[i + 3], key)
  redis.call('SADD', reverseKey, ARGV[i + 3])
end
for i = 1, previousCount do
  if not retained[ARGV[i + 3]] then redis.call('SREM', KEYS[i + 3], key) end
end

if remove then
  redis.call('SREM', KEYS[2], key)
  if KEYS[2] ~= KEYS[3] then redis.call('SREM', KEYS[3], key) end
else
  redis.call('SADD', KEYS[2], key)
end
return 1
`

const MAX_PRUNE_ATTEMPTS = 3
const PRUNE_MISSING_KEY = `
local key = ARGV[1]
local tags = tonumber(ARGV[2])
if redis.call('EXISTS', KEYS[1]) > 0 then return 1 end
-- The key's tag associations may have changed since the client read them.
if redis.call('SCARD', KEYS[2]) ~= tags then return -1 end
for i = 1, tags do
  if redis.call('SISMEMBER', KEYS[2], ARGV[i + 2]) == 0 then return -1 end
end
-- Redis does not roll back partial scripts. Validate every set and mutation
-- before removing any membership, so a repaired key remains discoverable.
for i = 3, #KEYS do
  local reply = redis.call('TYPE', KEYS[i])
  local kind = type(reply) == 'table' and reply.ok or reply
  if kind ~= 'none' and kind ~= 'set' then
    return -2
  end
  if redis.acl_check_cmd and not redis.acl_check_cmd('SREM', KEYS[i], key) then
    return redis.error_reply('NOPERM RedisTagIndex pruning requires SREM on index sets.')
  end
end
if redis.acl_check_cmd and not redis.acl_check_cmd('DEL', KEYS[2]) then
  return redis.error_reply('NOPERM RedisTagIndex pruning requires DEL on reverse keys.')
end
for i = 3, #KEYS do redis.call('SREM', KEYS[i], key) end
redis.call('DEL', KEYS[2])
return 0
`

interface RedisTagIndexOptions {
  /** Redis client used for tag and known-key sets. */
  client: Redis
  /** Redis key prefix for index data. Defaults to `layercache:tag-index`. */
  prefix?: string
  /** Redis SCAN count hint used by pattern and prefix discovery. Defaults to 100. */
  scanCount?: number
  /** Number of shards for known-key sets. Defaults to 16. */
  knownKeysShards?: number
  /** During a shard-count reduction, also visit numbered shards from this previous count. */
  previousKnownKeysShards?: number
  /** Optional logger for legacy index warnings. */
  logger?: CacheLogger
  /**
   * Optional RedisLayer key prefix when that layer is the only authoritative store
   * and uses this same standalone/Sentinel primary and database. Enables lazy
   * cleanup of missing values. Requires write-through in CacheStack. Leave unset
   * when using write-behind, independent stores, or multiple layers.
   */
  authoritativeValuePrefix?: string
  /** Opt into per-entry atomic CacheStack writes on the authoritative Redis instance (Redis 7+). */
  atomicValueWrites?: boolean
}

interface RedisTagIndexMigrationResult {
  migratedKeys: number
}

export class RedisTagIndex implements CacheTagIndex {
  private readonly client: Redis
  private readonly prefix: string
  private readonly scanCount: number
  private readonly knownKeysShards: number
  private readonly numberedKnownKeysReadShards: number
  private readonly logger?: CacheLogger
  private readonly authoritativeValuePrefix?: string
  private readonly atomicValueWrites: boolean
  private warnedLegacyKnownKeys = false

  constructor(options: RedisTagIndexOptions) {
    this.client = options.client
    this.prefix = options.prefix ?? 'layercache:tag-index'
    this.scanCount = options.scanCount ?? 100
    this.knownKeysShards = normalizeKnownKeysShards(options.knownKeysShards)
    const previous = options.previousKnownKeysShards
    if (
      previous !== undefined &&
      (!Number.isSafeInteger(previous) || previous <= this.knownKeysShards || previous > MAX_TRANSITION_SHARDS)
    ) {
      throw new Error(
        `RedisTagIndex.previousKnownKeysShards must be an integer greater than knownKeysShards and at most ${MAX_TRANSITION_SHARDS}.`
      )
    }
    this.numberedKnownKeysReadShards = previous ?? (this.knownKeysShards === 1 ? 0 : this.knownKeysShards)
    this.logger = options.logger
    this.authoritativeValuePrefix = options.authoritativeValuePrefix
    this.atomicValueWrites = options.atomicValueWrites === true
    if (this.atomicValueWrites && this.authoritativeValuePrefix === undefined) {
      throw new Error('RedisTagIndex.atomicValueWrites requires authoritativeValuePrefix.')
    }
    if (
      this.authoritativeValuePrefix !== undefined &&
      'nodes' in this.client &&
      typeof this.client.nodes === 'function'
    ) {
      throw new Error('RedisTagIndex.authoritativeValuePrefix requires a standalone Redis or Sentinel client.')
    }
    if (
      this.authoritativeValuePrefix !== undefined &&
      (options.prefix === undefined ||
        options.prefix.length === 0 ||
        this.authoritativeValuePrefix.length === 0 ||
        this.authoritativeValuePrefix.startsWith(`${this.prefix}:`) ||
        `${this.prefix}:`.startsWith(this.authoritativeValuePrefix))
    ) {
      throw new Error(
        'RedisTagIndex authoritative pruning requires explicit nonempty and disjoint index and value prefixes.'
      )
    }
  }

  [VALIDATE_REDIS_TAG_INDEX_AUTHORITY](
    layers: readonly CacheLayer[],
    writeStrategy: CacheStackOptions['writeStrategy']
  ): boolean {
    const prefix = this.authoritativeValuePrefix
    if (prefix === undefined) return false
    if (writeStrategy === 'write-behind') {
      throw new Error(
        'RedisTagIndex authoritative pruning does not support writeStrategy "write-behind". Use "write-through" or omit authoritativeValuePrefix.'
      )
    }
    const [layer] = layers
    if (layers.length !== 1 || layer === undefined || !matchesRedisValueLocation(layer, this.client, prefix)) {
      throw new Error(
        'RedisTagIndex authoritative pruning requires a single RedisLayer with the same client and value prefix.'
      )
    }
    return true
  }

  [CONNECT_ATOMIC_REDIS_WRITER](layer: KnownRedisLayer): AtomicRedisWriter | undefined {
    if (!this.atomicValueWrites) return undefined
    const prepareValue = layer[PREPARE_ATOMIC_REDIS_VALUE]?.bind(layer)
    if (!prepareValue) throw new Error('RedisTagIndex.atomicValueWrites requires a compatible RedisLayer.')
    return async (key, value, ttl, tags, canStart) => {
      if (canStart?.() === false) return false
      const prepared = await prepareValue(key, value, ttl)
      const expire = prepared.ttl && prepared.ttl > 0 ? prepared.ttl : 0
      if (!Number.isSafeInteger(expire)) {
        throw new Error('RedisTagIndex.atomicValueWrites requires an integer millisecond TTL.')
      }
      const reverseKey = this.keyTagsKey(key)
      const next = [...new Set(tags)]
      for (let attempt = 0; attempt < MAX_MEMBERSHIP_ATTEMPTS; attempt++) {
        if (canStart?.() === false) return false
        const previous =
          tags === undefined
            ? []
            : await prepared.runCommand('read-tag-memberships', () => this.client.smembers(reverseKey))
        if (canStart?.() === false) return false
        const keys = [
          prepared.valueKey,
          this.knownKeysKeyFor(key),
          reverseKey,
          ...previous.map((tag) => this.tagKeysKey(tag)),
          ...next.map((tag) => this.tagKeysKey(tag))
        ]
        const written = await prepared.runCommand('set-with-tags', () =>
          this.client.eval(
            WRITE_VALUE_AND_TAGS,
            keys.length,
            ...keys,
            key,
            prepared.payload,
            expire,
            tags === undefined ? 0 : 1,
            previous.length,
            ...previous,
            ...next
          )
        )
        if (written === 1 || written === '1') return true
        if (written !== 0 && written !== '0') throw new Error('Unexpected RedisTagIndex atomic write reply.')
      }
      throw new Error('RedisTagIndex atomic write exceeded the membership retry limit.')
    }
  }

  async [CLEAN_UP_CACHE_MISS](key: string): Promise<void> {
    // A miss may be stale by the time we reach the shared index. Only prune
    // when the same Redis operation can verify that the payload is still absent.
    const prefix = this.authoritativeValuePrefix
    if (prefix !== undefined) await this.retainIndexedKey(key, `${prefix}${key}`)
  }

  /**
   * Records a key as known without changing tag assignments.
   */
  async touch(key: string): Promise<void> {
    await this.client.sadd(this.knownKeysKeyFor(key), key)
  }

  /**
   * Replaces the tags associated with a key and records the key as known.
   */
  async track(key: string, tags: string[]): Promise<void> {
    await this.replaceMemberships(key, [...new Set(tags)], false)
  }

  /**
   * Removes a key from all tag mappings and known-key tracking.
   */
  async remove(key: string): Promise<void> {
    await this.replaceMemberships(key, [], true)
  }

  async [REMOVE_AFTER_CACHE_DELETE](key: string): Promise<void> {
    if (this.authoritativeValuePrefix !== undefined) {
      await this.retainIndexedKey(key, `${this.authoritativeValuePrefix}${key}`)
      return
    }
    await this.replaceMemberships(key, [], true, true)
  }

  private async replaceMemberships(
    key: string,
    tags: string[],
    remove: boolean,
    preserveOnConflict = false
  ): Promise<void> {
    const reverseKey = this.keyTagsKey(key)
    const knownKey = this.knownKeysKeyFor(key)
    const legacyKey = remove ? this.legacyKnownKeysKey() : knownKey

    for (let attempt = 0; attempt < MAX_MEMBERSHIP_ATTEMPTS; attempt++) {
      const previousTags = await this.client.smembers(reverseKey)
      // For a retag that lost the snapshot race, the other writer may own
      // the payload. Keep both sets rather than deleting the winner's tags.
      const nextTags = !remove && attempt > 0 ? [...new Set([...previousTags, ...tags])] : tags
      const keys = [
        reverseKey,
        knownKey,
        legacyKey,
        ...[...previousTags, ...nextTags].map((tag) => this.tagKeysKey(tag))
      ]
      let committed: unknown
      try {
        committed = await this.client.eval(
          REPLACE_MEMBERSHIPS,
          keys.length,
          ...keys,
          key,
          remove ? '1' : '0',
          previousTags.length,
          ...previousTags,
          ...nextTags
        )
      } catch (error) {
        if (!isEvalUnavailable(error)) throw error
        // The server rejected EVAL before running it. An ambiguous failure
        // (e.g. a timeout) must not repeat a possibly committed mutation.
        if (attempt > 0 && !remove) throw new Error('RedisTagIndex requires scripting to preserve concurrent retags.')
        await this.replaceLegacyMemberships(key, previousTags, nextTags, remove)
        return
      }

      // stringNumbers clients represent integer replies as strings.
      if (committed === 1 || committed === '1') return
      if (preserveOnConflict && (committed === 0 || committed === '0')) return
      if (committed === -1 || committed === '-1') {
        throw new Error('WRONGTYPE RedisTagIndex requires set keys.')
      }
      if (committed === -2 || committed === '-2') {
        // The TYPE ACL was denied during read-only script preflight.
        if (attempt > 0 && !remove) throw new Error('RedisTagIndex requires scripting to preserve concurrent retags.')
        await this.replaceLegacyMemberships(key, previousTags, nextTags, remove)
        return
      }
    }

    throw new Error('RedisTagIndex membership changed repeatedly during update.')
  }

  private async replaceLegacyMemberships(
    key: string,
    previousTags: string[],
    tags: string[],
    remove: boolean
  ): Promise<void> {
    const reverseKey = this.keyTagsKey(key)
    const knownKey = this.knownKeysKeyFor(key)
    const next = new Set(tags)
    // With scripts disabled we cannot prevent interleaved retags, but never
    // temporarily remove a key from a tag that the same operation retains.
    const pipeline = this.client.pipeline()
    for (const tag of tags) {
      pipeline.sadd(this.tagKeysKey(tag), key)
    }
    for (const tag of previousTags) {
      if (next.has(tag)) continue
      pipeline.srem(this.tagKeysKey(tag), key)
    }
    pipeline.del(reverseKey)
    if (remove) {
      pipeline.srem(knownKey, key)
      if (this.knownKeysShards > 1) pipeline.srem(this.legacyKnownKeysKey(), key)
    } else {
      if (tags.length > 0) pipeline.sadd(reverseKey, ...tags)
      pipeline.sadd(knownKey, key)
    }
    const replies = await pipeline.exec()
    for (const [error] of replies ?? []) {
      if (error) throw error
    }
  }

  /**
   * Returns keys currently associated with a tag.
   */
  async keysForTag(tag: string): Promise<string[]> {
    if (this.authoritativeValuePrefix === undefined) {
      return this.client.smembers(this.tagKeysKey(tag))
    }
    const matches = new Set<string>()
    await this.forEachKeyForTag(tag, (key) => {
      matches.add(key)
    })
    return [...matches]
  }

  /**
   * Visits keys currently associated with a tag.
   */
  async forEachKeyForTag(tag: string, visitor: (key: string) => void | Promise<void>): Promise<void> {
    let cursor = '0'
    const tagKey = this.tagKeysKey(tag)

    do {
      const [nextCursor, keys] = await this.client.sscan(tagKey, cursor, 'COUNT', this.scanCount)
      cursor = nextCursor
      const matches = this.authoritativeValuePrefix === undefined ? keys : await this.filterLiveKeys(keys, tagKey)
      for (const key of matches) {
        await visitor(key)
      }
    } while (cursor !== '0')
  }

  /**
   * Returns known keys that start with a prefix.
   */
  async keysForPrefix(prefix: string): Promise<string[]> {
    const matches: string[] = []
    await this.forEachKeyForPrefix(prefix, (key) => {
      matches.push(key)
    })
    return matches
  }

  /**
   * Visits known keys that start with a prefix.
   */
  async forEachKeyForPrefix(prefix: string, visitor: (key: string) => void | Promise<void>): Promise<void> {
    const visited = new Set<string>()
    for await (const knownKeysKey of this.knownKeysKeysForRead()) {
      let cursor = '0'

      do {
        const [nextCursor, keys] = await this.client.sscan(knownKeysKey, cursor, 'COUNT', this.scanCount)
        cursor = nextCursor
        const candidates = keys.filter((key) => key.startsWith(prefix) && !visited.has(key))
        const matches =
          this.authoritativeValuePrefix === undefined ? candidates : await this.filterLiveKeys(candidates, knownKeysKey)
        for (const key of matches) {
          if (!visited.has(key)) {
            visited.add(key)
            await visitor(key)
          }
        }
      } while (cursor !== '0')
    }
  }

  /**
   * Returns the tags currently associated with a key.
   */
  async tagsForKey(key: string): Promise<string[]> {
    return this.client.smembers(this.keyTagsKey(key))
  }

  /**
   * Returns known keys matching a wildcard pattern.
   */
  async matchPattern(pattern: string): Promise<string[]> {
    const matches: string[] = []
    await this.forEachKeyMatchingPattern(pattern, (key) => {
      matches.push(key)
    })
    return matches
  }

  /**
   * Visits known keys matching a wildcard pattern.
   */
  async forEachKeyMatchingPattern(pattern: string, visitor: (key: string) => void | Promise<void>): Promise<void> {
    const visited = new Set<string>()
    for await (const knownKeysKey of this.knownKeysKeysForRead()) {
      let cursor = '0'

      do {
        const [nextCursor, keys] = await this.client.sscan(
          knownKeysKey,
          cursor,
          'MATCH',
          pattern,
          'COUNT',
          this.scanCount
        )
        cursor = nextCursor
        const candidates = keys.filter((key) => PatternMatcher.matches(pattern, key) && !visited.has(key))
        const matches =
          this.authoritativeValuePrefix === undefined ? candidates : await this.filterLiveKeys(candidates, knownKeysKey)
        for (const key of matches) {
          if (!visited.has(key)) {
            visited.add(key)
            await visitor(key)
          }
        }
      } while (cursor !== '0')
    }
  }

  /**
   * Clears all Redis tag-index state under this prefix.
   */
  async clear(): Promise<void> {
    const indexKeys = await this.scanIndexKeys()
    if (indexKeys.length === 0) {
      return
    }

    await this.client.del(...indexKeys)
  }

  async migrateLegacyKnownKeys(): Promise<RedisTagIndexMigrationResult> {
    if (this.knownKeysShards === 1) {
      return { migratedKeys: 0 }
    }

    const legacyKey = this.legacyKnownKeysKey()
    let cursor = '0'
    let migratedKeys = 0

    do {
      const [nextCursor, keys] = await this.client.sscan(legacyKey, cursor, 'COUNT', this.scanCount)
      cursor = nextCursor
      if (keys.length === 0) {
        continue
      }

      const pipeline = this.client.pipeline()
      for (const key of keys) {
        pipeline.sadd(this.knownKeysKeyFor(key), key)
      }
      await pipeline.exec()
      migratedKeys += keys.length
    } while (cursor !== '0')

    if (migratedKeys > 0) {
      await this.client.del(legacyKey)
    }

    return { migratedKeys }
  }

  /**
   * Checks one Redis SSCAN page of known keys. Reuse the returned cursor until
   * it is null to sweep configured shards, including the legacy set and any
   * retained shards from previousKnownKeysShards. Redis COUNT is a
   * hint, not a strict page size. This requires authoritativeValuePrefix.
   */
  async pruneMissingKeys(cursor = '0:0'): Promise<{ cursor: string | null; scanned: number; missing: number }> {
    if (this.authoritativeValuePrefix === undefined) {
      throw new Error('RedisTagIndex.pruneMissingKeys requires authoritativeValuePrefix.')
    }
    const match = /^(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(cursor)
    const setIndex = match ? Number(match[1]) : -1
    const scanCursor = match?.[2]
    if (setIndex < 0 || setIndex > this.numberedKnownKeysReadShards || scanCursor === undefined) {
      throw new Error('RedisTagIndex.pruneMissingKeys received an invalid cursor.')
    }
    const scanSet = setIndex === 0 ? this.legacyKnownKeysKey() : this.numberedKnownKeysKey(setIndex - 1)

    const [next, keys] = await this.client.sscan(scanSet, scanCursor, 'COUNT', this.scanCount)
    const unique = [...new Set(keys)]
    const missing = unique.length - (await this.filterLiveKeys(unique, scanSet)).length
    const nextCursor =
      next !== '0' ? `${setIndex}:${next}` : setIndex < this.numberedKnownKeysReadShards ? `${setIndex + 1}:0` : null
    return { cursor: nextCursor, scanned: keys.length, missing }
  }

  private async filterLiveKeys(keys: string[], discoveredIndexKey?: string): Promise<string[]> {
    const prefix = this.authoritativeValuePrefix
    if (prefix === undefined || keys.length === 0) return keys
    const pipeline = this.client.pipeline()
    for (const key of keys) pipeline.exists(`${prefix}${key}`)
    const statuses = await pipeline.exec()
    if (statuses === null || statuses.length !== keys.length) {
      throw new Error('RedisTagIndex received an incomplete value-existence probe.')
    }

    const live: string[] = []
    for (const [index, key] of keys.entries()) {
      const status = statuses[index]
      if (status === undefined) throw new Error('RedisTagIndex received an incomplete value-existence reply.')
      const [error, count] = status
      if (error) throw error
      if (count === 1 || count === '1' || (await this.retainIndexedKey(key, `${prefix}${key}`, discoveredIndexKey))) {
        live.push(key)
      }
    }
    return live
  }

  private async retainIndexedKey(key: string, valueKey: string, discoveredIndexKey?: string): Promise<boolean> {
    const reverse = this.keyTagsKey(key)
    for (let attempt = 0; attempt < MAX_PRUNE_ATTEMPTS; attempt++) {
      const tags = await this.client.smembers(reverse)
      const memberships = new Set([
        this.knownKeysKeyFor(key),
        this.legacyKnownKeysKey(),
        ...tags.map((tag) => this.tagKeysKey(tag))
      ])
      // After a shard-count change, the scanned shard can differ from today's hash.
      if (discoveredIndexKey !== undefined) memberships.add(discoveredIndexKey)
      const keys = [valueKey, reverse, ...memberships]
      const result = await this.client.eval(PRUNE_MISSING_KEY, keys.length, ...keys, key, tags.length, ...tags)
      if (result === 1 || result === '1') return true
      if (result === 0 || result === '0') return false
      if (result === -2 || result === '-2') throw new Error('WRONGTYPE RedisTagIndex requires set keys.')
    }
    // Keep a contended member rather than removing an association we couldn't verify.
    return true
  }

  private async scanIndexKeys(): Promise<string[]> {
    const matches: string[] = []
    let cursor = '0'
    const pattern = `${this.prefix}:*`

    do {
      const [nextCursor, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', this.scanCount)
      cursor = nextCursor
      matches.push(...keys)
    } while (cursor !== '0')

    return matches
  }

  private knownKeysKeyFor(key: string): string {
    if (this.knownKeysShards === 1) return this.legacyKnownKeysKey()
    return this.numberedKnownKeysKey(simpleHash(key) % this.knownKeysShards)
  }

  private async *knownKeysKeysForRead(): AsyncGenerator<string> {
    const legacyKey = this.legacyKnownKeysKey()
    if (this.knownKeysShards === 1) {
      yield legacyKey
    } else if ((await this.client.exists(legacyKey)) > 0) {
      this.warnLegacyKnownKeys(legacyKey)
      yield legacyKey
    }

    for (let shard = 0; shard < this.numberedKnownKeysReadShards; shard++) {
      yield this.numberedKnownKeysKey(shard)
    }
  }

  private numberedKnownKeysKey(shard: number): string {
    return `${this.legacyKnownKeysKey()}:${shard}`
  }

  private legacyKnownKeysKey(): string {
    return `${this.prefix}:keys`
  }

  private warnLegacyKnownKeys(legacyKey: string): void {
    if (this.warnedLegacyKnownKeys) {
      return
    }

    this.warnedLegacyKnownKeys = true
    const message =
      'RedisTagIndex detected a legacy RedisTagIndex known-key set. Run `layercache migrate-tag-index` to migrate keys into the sharded layout.'
    if (this.logger?.warn) {
      this.logger.warn(message, { legacyKey, knownKeysShards: this.knownKeysShards })
      return
    }
    console.warn(`[layercache] ${message}`, { legacyKey, knownKeysShards: this.knownKeysShards })
  }

  private keyTagsKey(key: string): string {
    return `${this.prefix}:key:${encodeURIComponent(key)}`
  }

  private tagKeysKey(tag: string): string {
    return `${this.prefix}:tag:${encodeURIComponent(tag)}`
  }
}

function isEvalUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ReplyError' &&
    (/^NOPERM .*['"]eval['"] command/i.test(error.message) || /^ERR unknown command ['"]eval['"]/i.test(error.message))
  )
}

function normalizeKnownKeysShards(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_KNOWN_KEYS_SHARDS
  }

  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('RedisTagIndex.knownKeysShards must be a positive integer.')
  }

  return value
}

function simpleHash(value: string): number {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0
  }
  return hash
}
