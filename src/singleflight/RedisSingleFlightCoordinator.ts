import { randomUUID } from 'node:crypto'
import type { Cluster, Redis } from 'ioredis'
import type { CacheSingleFlightCoordinator, CacheSingleFlightExecutionOptions, CacheSingleFlightLease } from '../types'
import { DEFAULT_SINGLE_FLIGHT_MAX_HOLD_MS } from './timing'

interface RedisSingleFlightCoordinatorOptions {
  /** Redis client used for lock acquisition, renewal, and release. */
  client: Redis | Cluster
  /** Redis key prefix for single-flight locks. Defaults to `layercache:singleflight`. */
  prefix?: string
  /** Per-command timeout in milliseconds for Redis operations. */
  commandTimeoutMs?: number
}

const ACQUIRE_SCRIPT = `
local time = redis.call("time")
local owner = ARGV[1] .. ":" .. time[1] .. ":" .. time[2]
return redis.call("set", KEYS[1], owner, "PX", ARGV[2], "NX")
`

const RELEASE_SCRIPT = `
local owner = redis.call("get", KEYS[1])
if owner and string.sub(owner, 1, #ARGV[1] + 1) == ARGV[1] .. ":" then
  return redis.call("del", KEYS[1])
end
return 0
`

const RENEW_SCRIPT = `
local owner = redis.call("get", KEYS[1])
if not owner or string.sub(owner, 1, #ARGV[1] + 1) ~= ARGV[1] .. ":" then
  return 0
end

-- Derive the remaining budget from Redis's clock, not the client's: a renewal
-- delayed in transit cannot extend past the original owner's hold deadline.
local seconds, micros = string.match(owner, ":(%d+):(%d+)$")
local now = redis.call("time")
local elapsedMs = (tonumber(now[1]) - tonumber(seconds)) * 1000
  + math.floor((tonumber(now[2]) - tonumber(micros)) / 1000)
local ttl = math.min(tonumber(ARGV[2]), tonumber(ARGV[3]) - elapsedMs)
if ttl <= 0 then
  return 0
end
redis.call("pexpire", KEYS[1], ttl)
return ttl
`

export class RedisSingleFlightCoordinator implements CacheSingleFlightCoordinator {
  private readonly client: Redis | Cluster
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
    const maxHoldMs = options.maxHoldMs ?? DEFAULT_SINGLE_FLIGHT_MAX_HOLD_MS
    if (!Number.isSafeInteger(maxHoldMs) || maxHoldMs <= 0) {
      throw new Error('RedisSingleFlightCoordinator maxHoldMs must be a positive integer.')
    }
    const leaseMs = Math.min(options.leaseMs, maxHoldMs)
    const lockKey = `${this.prefix}:${encodeURIComponent(key)}`
    const token = randomUUID()
    const acquireStartedAt = performance.now()
    const acquired = await this.runCommand(`acquire("${key}")`, () =>
      this.client.eval(ACQUIRE_SCRIPT, 1, lockKey, token, String(leaseMs))
    )

    if (acquired === 'OK') {
      const lease = this.watchLease(key, lockKey, token, leaseMs, maxHoldMs, options.renewIntervalMs, acquireStartedAt)
      const release = async () => {
        lease.stop()
        await this.runCommand(`release("${key}")`, () => this.client.eval(RELEASE_SCRIPT, 1, lockKey, token))
      }

      let result: T
      try {
        result = await worker(lease)
      } catch (workerError) {
        try {
          await release()
        } catch (releaseError) {
          // Diagnostics cannot mask the worker's rejection, even if they fail.
          try {
            void Promise.resolve(options.onReleaseError?.(releaseError)).catch(() => undefined)
          } catch {
            // A synchronous diagnostic failure must not mask it either.
          }
        }
        throw workerError
      }

      await release()
      return result
    }

    return waiter()
  }

  private watchLease(
    key: string,
    lockKey: string,
    token: string,
    leaseMs: number,
    maxHoldMs: number,
    renewInterval: number | undefined,
    startedAt: number
  ): CacheSingleFlightLease & { stop(): void } {
    const controller = new AbortController()
    const renewIntervalMs = renewInterval ?? Math.max(100, Math.floor(leaseMs / 2))
    // Time commands from dispatch, not from the reply. Redis could apply the
    // TTL immediately and the network could delay the response.
    const usableMs = (ttl: number) => ttl - Math.min(10, ttl / 10)
    const deadline = startedAt + usableMs(maxHoldMs)
    let expiresAt = startedAt + usableMs(leaseMs)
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
    if (!stopped && renewIntervalMs > 0 && renewIntervalMs < leaseMs) {
      renewTimer = setInterval(() => {
        if (renewing || !isActive()) return
        renewing = true
        const renewedAt = performance.now()
        void this.runCommand(`renew("${lockKey}")`, () =>
          this.client.eval(RENEW_SCRIPT, 1, lockKey, token, String(leaseMs), String(maxHoldMs))
        )
          .then((renewed) => {
            if (!isActive()) return
            if (typeof renewed !== 'number' || renewed <= 0) {
              loseLease()
              return
            }
            expiresAt = Math.min(deadline, renewedAt + usableMs(renewed))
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
