import type { CacheLayer, CacheStackOptions, CacheTagIndex } from '../types'

export const VALIDATE_REDIS_TAG_INDEX_AUTHORITY = Symbol.for('layercache.validateRedisTagIndexAuthority')
export const MATCH_REDIS_VALUE_LOCATION = Symbol.for('layercache.matchRedisValueLocation')
export const CLEAN_UP_CACHE_MISS = Symbol.for('layercache.cleanUpCacheMiss')
export const REMOVE_AFTER_CACHE_DELETE = Symbol.for('layercache.removeAfterCacheDelete')
export const CONNECT_ATOMIC_REDIS_WRITER = Symbol.for('layercache.connectAtomicRedisWriter')
export const PREPARE_ATOMIC_REDIS_VALUE = Symbol.for('layercache.prepareAtomicRedisValue')
export const READ_FOR_SLIDING_TTL = Symbol.for('layercache.readForSlidingTtl')

export interface SlidingRead {
  stored: unknown | null
  extend?: (stored: unknown, ttl: number | undefined) => Promise<void>
}

export interface PreparedRedisWrite {
  valueKey: string
  payload: string | Buffer
  ttl: number | undefined
  runCommand<T>(operation: string, command: () => Promise<T>): Promise<T>
}
export type AtomicRedisWriter = (
  key: string,
  value: unknown,
  ttl: number | undefined,
  tags: readonly string[] | undefined,
  canStart?: () => boolean
) => Promise<boolean>

type WriteStrategy = CacheStackOptions['writeStrategy']

type AuthorityCheckedIndex = CacheTagIndex & {
  [VALIDATE_REDIS_TAG_INDEX_AUTHORITY]?(layers: readonly CacheLayer[], writeStrategy: WriteStrategy): boolean
  [CONNECT_ATOMIC_REDIS_WRITER]?(layer: KnownRedisLayer): AtomicRedisWriter | undefined
  [CLEAN_UP_CACHE_MISS]?(key: string): Promise<void>
  [REMOVE_AFTER_CACHE_DELETE]?(key: string): Promise<void>
}

export type KnownRedisLayer = CacheLayer & {
  [MATCH_REDIS_VALUE_LOCATION]?(client: object, prefix: string): boolean
  [PREPARE_ATOMIC_REDIS_VALUE]?(key: string, value: unknown, ttl?: number): Promise<PreparedRedisWrite>
  [READ_FOR_SLIDING_TTL]?(key: string): Promise<SlidingRead>
}

export function validateRedisTagIndexAuthority(
  index: AuthorityCheckedIndex | undefined,
  layers: readonly CacheLayer[],
  writeStrategy: WriteStrategy
) {
  return index?.[VALIDATE_REDIS_TAG_INDEX_AUTHORITY]?.(layers, writeStrategy) === true
}

export function connectAtomicRedisWriter(index: AuthorityCheckedIndex | undefined, layer: CacheLayer) {
  return index?.[CONNECT_ATOMIC_REDIS_WRITER]?.(layer)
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
