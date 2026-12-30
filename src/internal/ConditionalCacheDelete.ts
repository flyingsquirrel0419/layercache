import type { CacheLayer } from '../types'

/** Internal. Implemented by shared layers that can compare and delete in one step. */
export const captureConditionalDelete = Symbol.for('layercache.captureConditionalDelete')

export interface ConditionalCacheDelete {
  readonly existed: boolean
  /** Decoded value from the exact bytes used by the atomic delete. Null if absent or undecodable. */
  readonly stored: unknown
  /** True if this removed the old value, or the key was already absent. */
  deleteIfUnchanged(): Promise<boolean>
}

export interface ConditionalDeleteLayer extends CacheLayer {
  [captureConditionalDelete](key: string): Promise<ConditionalCacheDelete>
}

export function supportsConditionalDelete(layer: CacheLayer): layer is ConditionalDeleteLayer {
  return captureConditionalDelete in layer
}
