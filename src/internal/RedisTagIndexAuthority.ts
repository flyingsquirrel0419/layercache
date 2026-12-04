import type { CacheLayer, CacheTagIndex } from '../types'

export const VALIDATE_REDIS_TAG_INDEX_AUTHORITY = Symbol('validateRedisTagIndexAuthority')
export const MATCH_REDIS_VALUE_LOCATION = Symbol('matchRedisValueLocation')

type AuthorityCheckedIndex = CacheTagIndex & {
  [VALIDATE_REDIS_TAG_INDEX_AUTHORITY]?(layers: readonly CacheLayer[]): void
}

type KnownRedisLayer = CacheLayer & {
  [MATCH_REDIS_VALUE_LOCATION]?(client: object, prefix: string): boolean
}

export function validateRedisTagIndexAuthority(
  index: AuthorityCheckedIndex | undefined,
  layers: readonly CacheLayer[]
) {
  index?.[VALIDATE_REDIS_TAG_INDEX_AUTHORITY]?.(layers)
}

export function matchesRedisValueLocation(layer: KnownRedisLayer, client: object, prefix: string): boolean {
  return layer[MATCH_REDIS_VALUE_LOCATION]?.(client, prefix) === true
}
