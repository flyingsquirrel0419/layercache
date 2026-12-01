import { CacheFailureBackoffError } from '../backoff/CacheFailureBackoffError'
import type { CacheFailureBackoffStore, CacheLogger } from '../types'

export class FailureBackoff {
  constructor(
    private readonly store: CacheFailureBackoffStore,
    readonly durationMs: number | undefined,
    private readonly logger: CacheLogger
  ) {}

  async assertReady(key: string): Promise<void> {
    const retryAfterMs = await this.tryStore(key, 'read', () => this.store.retryAfterMs(key))
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      throw new CacheFailureBackoffError(retryAfterMs)
    }
  }

  async begin(key: string): Promise<string | undefined> {
    const attempt = await this.tryStore(key, 'begin', () => this.store.beginAttempt(key))
    if (attempt && 'retryAfterMs' in attempt) {
      throw new CacheFailureBackoffError(attempt.retryAfterMs)
    }
    return attempt?.token
  }

  async record(key: string, token: string, durationMs: number): Promise<void> {
    await this.tryStore(key, 'record', () => this.store.recordFailure(key, token, durationMs))
  }

  async clear(key: string): Promise<void> {
    await this.tryStore(key, 'clear', () => this.store.clear(key))
  }

  private async tryStore<T>(key: string, operation: string, action: () => Promise<T>): Promise<T | undefined> {
    try {
      return await action()
    } catch (error) {
      // Backoff is advisory; don't turn a backend outage into an origin outage.
      this.logger.warn?.('failure-backoff-store-error', { key, operation, error })
    }
  }
}
