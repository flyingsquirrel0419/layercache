import { randomUUID } from 'node:crypto'
import type Redis from 'ioredis'
import type { CacheSingleFlightCoordinator, CacheSingleFlightExecutionOptions, CacheSingleFlightLease } from '../types'

interface RedisSingleFlightCoordinatorOptions {
  /** Redis client used for lock acquisition, renewal, and release. */
  client: Redis
  /** Redis key prefix for single-flight locks. Defaults to `layercache:singleflight`. */
  prefix?: string
  /** Per-command timeout in milliseconds for Redis operations. */
  commandTimeoutMs?: number
}

const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`

const RENEW_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
end
return 0
`

export class RedisSingleFlightCoordinator implements CacheSingleFlightCoordinator {
  private readonly client: Redis
  private readonly prefix: string
  private readonly commandTimeoutMs: number | undefined

  constructor(options: RedisSingleFlightCoordinatorOptions) {
    this.client = options.client
    this.prefix = options.prefix ?? 'layercache:singleflight'
    this.commandTimeoutMs = this.normalizeCommandTimeoutMs(options.commandTimeoutMs)
  }

  /**
   * Executes `worker` when this process acquires the Redis lock; otherwise runs
   * `waiter` while another process owns the work.
   */
  async execute<T>(
    key: string,
    options: CacheSingleFlightExecutionOptions,
    worker: (lease?: CacheSingleFlightLease) => Promise<T>,
    waiter: () => Promise<T>
  ): Promise<T> {
    const lockKey = `${this.prefix}:${encodeURIComponent(key)}`
    const token = randomUUID()
    const acquireStartedAt = performance.now()
    const acquired = await this.runCommand(`acquire("${key}")`, () =>
      this.client.set(lockKey, token, 'PX', options.leaseMs, 'NX')
    )

    if (acquired === 'OK') {
      const lease = this.watchLease(key, lockKey, token, options, acquireStartedAt)
      try {
        return await worker(lease)
      } finally {
        lease.stop()
        await this.runCommand(`release("${key}")`, () => this.client.eval(RELEASE_SCRIPT, 1, lockKey, token))
      }
    }

    return waiter()
  }

  private watchLease(
    key: string,
    lockKey: string,
    token: string,
    options: CacheSingleFlightExecutionOptions,
    startedAt: number
  ): CacheSingleFlightLease & { stop(): void } {
    const controller = new AbortController()
    const renewIntervalMs = options.renewIntervalMs ?? Math.max(100, Math.floor(options.leaseMs / 2))
    // Time commands from dispatch, not from the reply. Redis could apply the
    // TTL immediately and the network could delay the response.
    const usableLeaseMs = options.leaseMs - Math.min(10, options.leaseMs / 10)
    let expiresAt = startedAt + usableLeaseMs
    let expiryTimer: ReturnType<typeof setTimeout> | undefined
    let renewTimer: ReturnType<typeof setInterval> | undefined
    let renewing = false
    let stopped = false

    const stop = () => {
      stopped = true
      clearTimeout(expiryTimer)
      clearInterval(renewTimer)
    }
    const loseLease = () => {
      stop()
      controller.abort(new Error(`Single-flight lease no longer valid for key "${key}".`))
    }
    const isActive = () => {
      if (!stopped && performance.now() >= expiresAt) loseLease()
      return !stopped
    }
    const armExpiry = () => {
      clearTimeout(expiryTimer)
      if (!isActive()) return
      expiryTimer = setTimeout(
        () => {
          if (isActive()) armExpiry()
        },
        Math.max(1, Math.ceil(expiresAt - performance.now()))
      )
      expiryTimer.unref?.()
    }

    armExpiry()
    if (!stopped && renewIntervalMs > 0 && renewIntervalMs < options.leaseMs) {
      renewTimer = setInterval(() => {
        if (renewing || !isActive()) return
        renewing = true
        const renewedAt = performance.now()
        void this.runCommand(`renew("${lockKey}")`, () =>
          this.client.eval(RENEW_SCRIPT, 1, lockKey, token, String(options.leaseMs))
        )
          .then((renewed) => {
            if (!isActive()) return
            if (renewed !== 1) {
              loseLease()
              return
            }
            expiresAt = renewedAt + usableLeaseMs
            armExpiry()
          })
          // A failed renewal cannot extend the last known validity window.
          .catch(() => undefined)
          .finally(() => {
            renewing = false
          })
      }, renewIntervalMs)
      renewTimer.unref?.()
    }

    return { signal: controller.signal, isActive, stop }
  }

  private normalizeCommandTimeoutMs(value: number | undefined): number | undefined {
    if (value === undefined) {
      return undefined
    }

    if (!Number.isFinite(value) || value <= 0) {
      throw new Error('RedisSingleFlightCoordinator.commandTimeoutMs must be a positive number.')
    }

    return value
  }

  private async runCommand<T>(operation: string, command: () => Promise<T>): Promise<T> {
    const promise = command()
    if (!this.commandTimeoutMs) {
      return promise
    }

    let timer: ReturnType<typeof setTimeout> | undefined

    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(`RedisSingleFlightCoordinator command ${operation} timed out after ${this.commandTimeoutMs}ms.`)
          )
        }, this.commandTimeoutMs)
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) {
        clearTimeout(timer)
      }
    })
  }
}
