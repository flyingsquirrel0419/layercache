/** Thrown during a cooldown after a failed fetch, when the key has no stale value to serve. */
export class CacheFailureBackoffError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`Fetcher retry suppressed by failure backoff (${retryAfterMs}ms remaining).`)
    this.name = 'CacheFailureBackoffError'
  }
}
