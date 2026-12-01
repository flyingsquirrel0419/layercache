/** A different fetch recently failed; this key has no stale value available to serve. */
export class CacheFailureBackoffError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`Fetcher retry suppressed by failure backoff (${retryAfterMs}ms remaining).`)
    this.name = 'CacheFailureBackoffError'
  }
}
