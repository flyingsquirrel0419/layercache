import type { CacheLayer } from '../types'

/** Internal opt-in for a shared backend with atomic compare-and-delete. */
export const captureConditionalDelete = Symbol('layercache.captureConditionalDelete')

export interface ConditionalCacheDelete {
  readonly existed: boolean
  /** True if the old value was removed or the key is already absent. */
  deleteIfUnchanged(): Promise<boolean>
}

export interface ConditionalDeleteLayer extends CacheLayer {
  [captureConditionalDelete](key: string): Promise<ConditionalCacheDelete>
}

export function supportsConditionalDelete(layer: CacheLayer): layer is ConditionalDeleteLayer {
  return captureConditionalDelete in layer
}
