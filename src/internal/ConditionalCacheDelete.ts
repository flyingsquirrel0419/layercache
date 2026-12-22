import type { CacheLayer } from '../types'

/** Internal opt-in for a shared backend with atomic compare-and-delete. */
export const captureConditionalDelete = Symbol.for('layercache.captureConditionalDelete')

export interface ConditionalCacheDelete {
  readonly existed: boolean
  /** Decoded value from the exact bytes used by the atomic delete. Null if absent or undecodable. */
  readonly stored: unknown
  /** True if the old value was removed or the key is already absent. */
  deleteIfUnchanged(): Promise<boolean>
}

export interface ConditionalDeleteLayer extends CacheLayer {
  [captureConditionalDelete](key: string): Promise<ConditionalCacheDelete>
}

export function supportsConditionalDelete(layer: CacheLayer): layer is ConditionalDeleteLayer {
  return captureConditionalDelete in layer
}
