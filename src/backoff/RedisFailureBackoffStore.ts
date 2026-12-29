import { randomUUID } from 'node:crypto'
import type { Cluster, Redis } from 'ioredis'
import type { CacheFailureBackoffAttempt, CacheFailureBackoffStore } from '../types'

interface RedisFailureBackoffStoreOptions {
  /** Existing ioredis client. The store does not close it. */
  client: Redis | Cluster
  /** Use a dedicated prefix, separate from cache data and unique per logical cache. */
  prefix?: string
  /** Lifetime of a generation token for in-flight attempts. Defaults to 300,000 ms. */
  attemptTtlMs?: number
  /** Per-command timeout. Defaults to 1,000 ms. */
  commandTimeoutMs?: number
}

const COOLDOWN = 'cooldown'

// Concurrent attempts share a generation, and the first failure starts the
// cooldown. A late failure, or one from before a successful write, is ignored.
const BEGIN_ATTEMPT_SCRIPT = `
local state = redis.call("get", KEYS[1])
if state == ARGV[1] then
  return {"cooldown", redis.call("pttl", KEYS[1])}
end
if state then
  redis.call("pexpire", KEYS[1], ARGV[3])
  return {"attempt", state}
end
redis.call("set", KEYS[1], ARGV[2], "PX", ARGV[3])
return {"attempt", ARGV[2]}
`

const RECORD_FAILURE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("set", KEYS[1], ARGV[2], "PX", ARGV[3])
end
return false
`

const READ_COOLDOWN_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pttl", KEYS[1])
end
return 0
`

/** Shares the cooldown after a failed fetch between processes. Cached values do not change. */
export class RedisFailureBackoffStore implements CacheFailureBackoffStore {
  private readonly client: Redis | Cluster
  private readonly prefix: string
  private readonly attemptTtlMs: number
  private readonly commandTimeoutMs: number

  constructor({
    client,
    prefix = 'layercache:failure-backoff',
    attemptTtlMs = 300_000,
    commandTimeoutMs = 1_000
  }: RedisFailureBackoffStoreOptions) {
    this.client = client
    this.prefix = prefix
    this.attemptTtlMs = this.validateMs('attemptTtlMs', attemptTtlMs)
    this.commandTimeoutMs = this.validateMs('commandTimeoutMs', commandTimeoutMs)
  }

  async retryAfterMs(key: string): Promise<number> {
    const result = await this.run(() => this.client.eval(READ_COOLDOWN_SCRIPT, 1, this.redisKey(key), COOLDOWN))
    return Math.max(0, Number(result))
  }

  async beginAttempt(key: string): Promise<CacheFailureBackoffAttempt> {
    const state = await this.run(() =>
      this.client.eval(BEGIN_ATTEMPT_SCRIPT, 1, this.redisKey(key), COOLDOWN, randomUUID(), this.attemptTtlMs)
    )
    // ioredis can return Redis integers as strings (stringNumbers: true),
    // so the reply tag, not the payload’s JS type, identifies a cooldown.
    if (Array.isArray(state) && state.length === 2) {
      const [kind, payload] = state
      if (kind === 'attempt' && typeof payload === 'string' && payload.length > 0) return { token: payload }
      if (kind === 'cooldown' && (typeof payload === 'number' || typeof payload === 'string')) {
        const remainingMs = Number(payload)
        if (Number.isSafeInteger(remainingMs)) return { retryAfterMs: Math.max(1, remainingMs) }
      }
    }
    throw new Error('Unexpected Redis failure-backoff attempt reply.')
  }

  async recordFailure(key: string, token: string, durationMs: number): Promise<void> {
    if (token === COOLDOWN) return
    const ttl = this.validateMs('durationMs', durationMs)
    await this.run(() => this.client.eval(RECORD_FAILURE_SCRIPT, 1, this.redisKey(key), token, COOLDOWN, ttl))
  }

  async clear(key: string): Promise<void> {
    await this.run(() => this.client.del(this.redisKey(key)))
  }

  private redisKey(key: string): string {
    return `${this.prefix}:${encodeURIComponent(key)}`
  }

  private validateMs(name: string, value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
      throw new RangeError(`RedisFailureBackoffStore.${name} must be a positive integer no larger than 2147483647.`)
    }
    return value
  }

  private async run<T>(command: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        command(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Redis failure-backoff command timed out.')), this.commandTimeoutMs)
          timer.unref?.()
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}
