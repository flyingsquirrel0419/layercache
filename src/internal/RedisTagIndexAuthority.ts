import type { CacheLayer, CacheStackOptions, CacheTagIndex } from '../types'

export const VALIDATE_REDIS_TAG_INDEX_AUTHORITY = Symbol.for('layercache.validateRedisTagIndexAuthority')
export const MATCH_REDIS_VALUE_LOCATION = Symbol.for('layercache.matchRedisValueLocation')
export const CLEAN_UP_CACHE_MISS = Symbol.for('layercache.cleanUpCacheMiss')
export const REMOVE_AFTER_CACHE_DELETE = Symbol.for('layercache.removeAfterCacheDelete')
export const READ_FOR_SLIDING_TTL = Symbol.for('layercache.readForSlidingTtl')

export interface SlidingRead {
  stored: unknown | null
  extend?: (stored: unknown, ttl: number | undefined) => Promise<void>
}

type WriteStrategy = CacheStackOptions['writeStrategy']

type AuthorityCheckedIndex = CacheTagIndex & {
  [VALIDATE_REDIS_TAG_INDEX_AUTHORITY]?(layers: readonly CacheLayer[], writeStrategy: WriteStrategy): boolean
  [CLEAN_UP_CACHE_MISS]?(key: string): Promise<void>
  [REMOVE_AFTER_CACHE_DELETE]?(key: string): Promise<void>
}

type KnownRedisLayer = CacheLayer & {
  [MATCH_REDIS_VALUE_LOCATION]?(client: object, prefix: string): boolean
  [READ_FOR_SLIDING_TTL]?(key: string): Promise<SlidingRead>
}

export function validateRedisTagIndexAuthority(
  index: AuthorityCheckedIndex | undefined,
  layers: readonly CacheLayer[],
  writeStrategy: WriteStrategy
) {
  return index?.[VALIDATE_REDIS_TAG_INDEX_AUTHORITY]?.(layers, writeStrategy) === true
}

export function matchesRedisValueLocation(layer: KnownRedisLayer, client: object, prefix: string): boolean {
  return layer[MATCH_REDIS_VALUE_LOCATION]?.(client, prefix) === true
}

export function cleanUpCacheMiss(index: AuthorityCheckedIndex, key: string): Promise<void> {
  return index[CLEAN_UP_CACHE_MISS]?.(key) ?? index.remove(key)
}

export function removeAfterCacheDelete(index: AuthorityCheckedIndex, key: string): Promise<void> {
  return index[REMOVE_AFTER_CACHE_DELETE]?.(key) ?? index.remove(key)
}

export function readForSlidingTtl(layer: KnownRedisLayer, key: string): Promise<SlidingRead> | undefined {
  return layer[READ_FOR_SLIDING_TTL]?.(key)
}
