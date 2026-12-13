import { CacheFailureBackoffError } from '../backoff/CacheFailureBackoffError'
import { DEFAULT_SINGLE_FLIGHT_LEASE_MS, DEFAULT_SINGLE_FLIGHT_TIMEOUT_MS } from '../singleflight/timing'
import type { StampedeGuard } from '../stampede/StampedeGuard'
import type {
  CacheCircuitBreakerOptions,
  CacheFetcher,
  CacheFetcherContext,
  CacheGetOptions,
  CacheLayer,
  CacheLogger,
  CacheRateLimitOptions,
  CacheSingleFlightCoordinator,
  CacheSingleFlightExecutionOptions,
  CacheSingleFlightLease,
  CacheStackEvents,
  CacheTagIndex,
  CacheWriteOptions,
  LayerTtlMap
} from '../types'
import { serializeKeyPart } from './CacheKeySerialization'
import type { CacheWriteFence, CacheWriteKind } from './CacheStackLayerWriter'
import type { CacheStackMaintenance } from './CacheStackMaintenance'
import { planFreshReadPolicies, shouldStartBackgroundRefresh } from './CacheStackRuntimePolicy'
import type { CircuitBreakerManager } from './CircuitBreakerManager'
import {
  type ConditionalCacheDelete,
  captureConditionalDelete,
  supportsConditionalDelete
} from './ConditionalCacheDelete'
import type { FailureBackoff } from './FailureBackoff'
import type { FetchRateLimiter } from './FetchRateLimiter'
import { FetchRateLimitError } from './FetchRateLimiter'
import type { MetricsCollector } from './MetricsCollector'
import { type SlidingRead, cleanUpCacheMiss, readForSlidingTtl } from './RedisTagIndexAuthority'
import { isStoredValueEnvelope, remainingStoredTtlMs, resolveStoredValue } from './StoredValue'
import type { TtlResolver } from './TtlResolver'

const DEFAULT_SINGLE_FLIGHT_POLL_MS = 50
const DEFAULT_BACKGROUND_REFRESH_TIMEOUT_MS = 30_000
const SINGLE_FLIGHT_BACKOFF_FACTOR = 2
const SINGLE_FLIGHT_BACKOFF_JITTER = 0.2
const SINGLE_FLIGHT_MAX_POLL_MS = 1_000

export type FetcherMetadata<T> = Omit<CacheFetcherContext<T>, 'signal'> & {
  evictionBaseline?: { stored: unknown }
}

type ReadMode = 'allow-stale' | 'fresh-only'
type SingleFlightWorker<T> = (lease?: CacheSingleFlightLease) => Promise<T | undefined>

type ReadHit<T> =
  | {
      found: true
      value: T | undefined
      stored: unknown
      state: 'fresh' | 'stale-while-revalidate' | 'stale-if-error'
      layerIndex: number
      layerName: string
      extendRedisTtl?: SlidingRead['extend']
    }
  | { found: false; value: undefined; stored: null; state: 'miss' }

class SingleFlightLeaseLostError extends Error {}
// Distinguishes a failure that must not be retried through coordinator
// degradation or caught by stale-if-error. Only the original error is public.
class EvictingFetcherError extends Error {
  constructor(readonly original: unknown) {
    super('Fetcher error rejected by evictOnError', { cause: original })
  }
}

interface EvictionSnapshot {
  locals: Array<{ layer: CacheLayer; stored: unknown }>
  shared: ConditionalCacheDelete[]
}

interface CacheStackReaderOptions {
  // Direct service objects
  layers: CacheLayer[]
  authoritativeRedis?: boolean
  metricsCollector: MetricsCollector
  maintenance: CacheStackMaintenance
  tagIndex: CacheTagIndex
  circuitBreakerManager: CircuitBreakerManager
  fetchRateLimiter: FetchRateLimiter
  failureBackoff?: FailureBackoff
  stampedeGuard: StampedeGuard
  ttlResolver: TtlResolver
  logger: CacheLogger

  // CacheStack method callbacks
  shouldSkipLayer: (layer: CacheLayer) => boolean
  handleLayerFailure: (layer: CacheLayer, operation: string, error: unknown) => Promise<null>
  emit: <K extends keyof CacheStackEvents>(event: K, data: CacheStackEvents[K]) => boolean
  emitError: (operation: string, context: Record<string, unknown>) => void
  formatError: (error: unknown) => string
  storeEntry: (
    key: string,
    kind: CacheWriteKind,
    value: unknown,
    options?: CacheWriteOptions,
    fence?: CacheWriteFence
  ) => Promise<boolean>
  evictEntry: (key: string, layers: CacheLayer[]) => Promise<void>
  recordCircuitFailure: (
    key: string,
    breakerKey: string,
    options: CacheCircuitBreakerOptions | undefined,
    error: unknown
  ) => void
  resolveLayerMs: (
    layerName: string,
    override: number | LayerTtlMap | undefined,
    globalDefault?: number | LayerTtlMap,
    fallback?: number
  ) => number | undefined
  sleep: (ms: number) => Promise<void>
  withTimeout: <T>(promise: Promise<T>, timeoutMs: number, createError: () => Error) => Promise<T>
  isDisconnecting: () => boolean
  isGracefulDegradationEnabled: () => boolean
  retryOriginOnSingleFlightError: boolean
  scheduleBackgroundRefreshDispatch: <T>(
    key: string,
    fetcher: CacheFetcher<T>,
    options?: CacheGetOptions,
    fetcherContext?: FetcherMetadata<T>
  ) => void

  // Config values
  stampedePrevention?: boolean
  singleFlightCoordinator?: CacheSingleFlightCoordinator
  singleFlightLeaseMs?: number
  singleFlightMaxHoldMs?: number
  singleFlightTimeoutMs?: number
  singleFlightPollMs?: number
  singleFlightRenewIntervalMs?: number
  backgroundRefreshTimeoutMs?: number
  negativeCaching?: boolean
  cacheNullValues?: boolean
  refreshAhead?: number | LayerTtlMap
  circuitBreaker?: CacheCircuitBreakerOptions
  fetcherRateLimit?: CacheRateLimitOptions
}

export class CacheStackReader {
  private readonly backgroundRefreshes = new Map<string, Promise<void>>()
  private readonly activeFetchControllers = new Set<AbortController>()

  constructor(private readonly options: CacheStackReaderOptions) {}

  get activeRefreshCount(): number {
    return this.backgroundRefreshes.size
  }

  async getPrepared<T>(
    normalizedKey: string,
    fetcher?: CacheFetcher<T>,
    options?: CacheGetOptions
  ): Promise<T | undefined> {
    const operationFence = {
      clearEpoch: this.options.maintenance.currentClearEpoch(),
      keyEpoch: this.options.maintenance.currentKeyEpoch(normalizedKey)
    }
    const hit = await this.readFromLayers<T>(normalizedKey, options, 'allow-stale')
    if (hit.found) {
      this.options.ttlResolver.recordAccess(normalizedKey)
      if (this.isNegativeStoredValue(hit.stored)) {
        this.options.metricsCollector.increment('negativeCacheHits')
      }

      if (hit.state === 'fresh') {
        this.options.metricsCollector.increment('hits')
        await this.applyFreshReadPolicies(normalizedKey, hit, options, fetcher)
        return hit.value
      }

      if (hit.state === 'stale-while-revalidate') {
        this.options.metricsCollector.increment('hits')
        this.options.metricsCollector.increment('staleHits')
        this.options.emit('stale-serve', { key: normalizedKey, state: hit.state, layer: hit.layerName })
        if (fetcher) {
          this.scheduleBackgroundRefresh(
            normalizedKey,
            fetcher,
            options,
            this.createFetcherContext(normalizedKey, hit, options)
          )
        }
        return hit.value
      }

      if (!fetcher) {
        this.options.metricsCollector.increment('hits')
        this.options.metricsCollector.increment('staleHits')
        this.options.emit('stale-serve', { key: normalizedKey, state: hit.state, layer: hit.layerName })
        return hit.value
      }

      try {
        return await this.fetchWithGuards(
          normalizedKey,
          fetcher,
          options,
          operationFence.clearEpoch,
          operationFence.keyEpoch,
          false,
          this.createFetcherContext(normalizedKey, hit, options)
        )
      } catch (error) {
        if (error instanceof CacheFailureBackoffError) {
          if (resolveStoredValue(hit.stored).state === 'expired') throw error
        } else {
          this.options.metricsCollector.increment('refreshErrors')
        }
        if (error instanceof EvictingFetcherError) throw error.original
        this.options.metricsCollector.increment('staleHits')
        this.options.logger.debug?.('stale-if-error', {
          key: normalizedKey,
          error: this.options.formatError(error)
        })
        return hit.value
      }
    }

    this.options.metricsCollector.increment('misses')
    if (!fetcher) {
      return undefined
    }

    try {
      return await this.fetchWithGuards(
        normalizedKey,
        fetcher,
        options,
        operationFence.clearEpoch,
        operationFence.keyEpoch,
        true,
        {
          key: normalizedKey,
          currentValue: undefined,
          state: 'miss'
        }
      )
    } catch (error) {
      throw error instanceof EvictingFetcherError ? error.original : error
    }
  }

  async cleanUpReadMiss(key: string): Promise<void> {
    if (!this.options.authoritativeRedis) {
      await cleanUpCacheMiss(this.options.tagIndex, key)
      return
    }

    const layer = this.options.layers[0]
    // The value layer and index share a client. Do not immediately repeat a
    // failed read against that Redis connection when degradation is active.
    if (!layer || this.options.shouldSkipLayer(layer)) return
    try {
      await cleanUpCacheMiss(this.options.tagIndex, key)
    } catch (error) {
      await this.options.handleLayerFailure(layer, 'miss-index-cleanup', error)
    }
  }

  async readLayerEntry(layer: CacheLayer, key: string, onUncertain?: () => void): Promise<unknown | null> {
    if (this.options.shouldSkipLayer(layer)) {
      onUncertain?.()
      return null
    }

    if (layer.getEntry) {
      try {
        return await layer.getEntry(key)
      } catch (error) {
        onUncertain?.()
        return this.options.handleLayerFailure(layer, 'read', error)
      }
    }

    try {
      return await layer.get(key)
    } catch (error) {
      onUncertain?.()
      return this.options.handleLayerFailure(layer, 'read', error)
    }
  }

  async backfill(
    key: string,
    stored: unknown,
    upToIndex: number,
    options?: CacheGetOptions,
    fence: CacheWriteFence = {
      clearEpoch: this.options.maintenance.currentClearEpoch(),
      keyEpoch: this.options.maintenance.currentKeyEpoch(key)
    }
  ): Promise<void> {
    if (upToIndex < 0) {
      return
    }

    const operations: Array<() => Promise<void>> = []

    for (let index = 0; index <= upToIndex; index += 1) {
      const layer = this.options.layers[index]
      if (!layer || this.options.shouldSkipLayer(layer)) {
        continue
      }

      const ttl =
        remainingStoredTtlMs(stored) ??
        this.options.resolveLayerMs(layer.name, options?.ttl, undefined, layer.defaultTtl)
      operations.push(async () => {
        try {
          await layer.set(key, stored, ttl)
        } catch (error) {
          await this.options.handleLayerFailure(layer, 'backfill', error)
          return
        }
        this.options.metricsCollector.increment('backfills')
        this.options.logger.debug?.('backfill', { key, layer: layer.name })
        this.options.emit('backfill', { key, layer: layer.name })
      })
    }

    const layers = this.options.layers.slice(0, upToIndex + 1).filter((layer) => Boolean(layer))
    const executeBackfills = async (): Promise<void> => {
      const pending: Array<Promise<void>> = []
      for (const operation of operations) pending.push(operation())
      await Promise.all(pending)
    }
    const cleanupBackfills = async (): Promise<void> => {
      const pending: Array<Promise<void>> = []
      for (const layer of layers) pending.push(layer.delete(key))
      await Promise.all(pending)
    }
    await this.options.maintenance.runFencedWrite(
      key,
      fence.clearEpoch,
      fence.keyEpoch,
      executeBackfills,
      cleanupBackfills
    )
  }

  abortAllFetches(): void {
    const error = this.disconnectError()
    for (const controller of this.activeFetchControllers) {
      controller.abort(error)
    }
  }

  private disconnectError(): Error {
    return new Error('CacheStack is disconnecting; cancelling pending fetches.')
  }

  getAllRefreshPromises(): Promise<void>[] {
    return [...this.backgroundRefreshes.values()]
  }

  private async readFromLayers<T>(
    key: string,
    options: CacheGetOptions | undefined,
    mode: ReadMode
  ): Promise<ReadHit<T>> {
    const readFence = {
      clearEpoch: this.options.maintenance.currentClearEpoch(),
      keyEpoch: this.options.maintenance.currentKeyEpoch(key)
    }
    let sawRetainableValue = false
    let uncertainRead = false

    for (let index = 0; index < this.options.layers.length; index += 1) {
      const layer = this.options.layers[index]
      if (!layer) continue
      const readStart = performance.now()
      const slidingRead =
        this.options.authoritativeRedis && options?.slidingTtl && !this.options.shouldSkipLayer(layer)
          ? await readForSlidingTtl(layer, key)?.catch(async (error): Promise<SlidingRead> => {
              uncertainRead = true
              await this.options.handleLayerFailure(layer, 'read', error)
              return { stored: null }
            })
          : undefined
      const stored = slidingRead
        ? slidingRead.stored
        : await this.readLayerEntry(layer, key, () => {
            uncertainRead = true
          })
      const readDuration = performance.now() - readStart
      this.options.metricsCollector.recordLatency(layer.name, readDuration)
      if (stored === null) {
        this.options.metricsCollector.incrementLayer('missesByLayer', layer.name)
        continue
      }

      const resolved = resolveStoredValue<T>(stored)
      if (resolved.state === 'expired') {
        await layer.delete(key)
        continue
      }

      sawRetainableValue = true

      if (mode === 'fresh-only' && resolved.state !== 'fresh') {
        continue
      }

      await this.options.tagIndex.touch(key)
      await this.backfill(key, stored, index - 1, options, readFence)
      this.options.metricsCollector.incrementLayer('hitsByLayer', layer.name)
      this.options.logger.debug?.('hit', { key, layer: layer.name, state: resolved.state })
      this.options.emit('hit', {
        key,
        layer: layer.name,
        state: resolved.state as CacheStackEvents['hit']['state']
      })
      return {
        found: true,
        value: this.isNegativeStoredValue(stored) ? undefined : (resolved.value as T),
        stored,
        state: resolved.state,
        layerIndex: index,
        layerName: layer.name,
        extendRedisTtl: slidingRead?.extend
      }
    }

    if (!sawRetainableValue && !uncertainRead) {
      await this.cleanUpReadMiss(key)
    }

    this.options.logger.debug?.('miss', { key, mode })
    this.options.emit('miss', { key, mode })
    return { found: false, value: undefined, stored: null, state: 'miss' }
  }

  private async fetchWithGuards<T>(
    key: string,
    fetcher: CacheFetcher<T>,
    options?: CacheGetOptions,
    expectedClearEpoch?: number,
    expectedKeyEpoch?: number,
    initialMissConfirmed = false,
    fetcherContext: FetcherMetadata<T> = {
      key,
      currentValue: undefined,
      state: 'miss'
    },
    refreshSignal?: AbortSignal
  ): Promise<T | undefined> {
    const backoffDuration = this.resolveFailureBackoffDuration(options)
    const clearEpoch = expectedClearEpoch ?? this.options.maintenance.currentClearEpoch()
    const keyEpoch = expectedKeyEpoch ?? this.options.maintenance.currentKeyEpoch(key)
    // Only the task chosen by the guard registers its controller. Other
    // callers merely wait on that task and cannot cancel it themselves.
    refreshSignal?.throwIfAborted()
    let controller: AbortController | undefined
    const singleFlightTask = async (): Promise<T | undefined> => {
      const taskController = controller ?? new AbortController()
      controller = taskController
      const { signal } = taskController
      if (this.options.isDisconnecting()) taskController.abort(this.disconnectError())
      signal.throwIfAborted()

      let workerFailed = false
      let workerError: unknown
      let originRejection: { error: unknown } | undefined
      let releaseFailedAfterWorker = false
      const { evictionBaseline, ...publicFetcherMetadata } = fetcherContext
      const populate: SingleFlightWorker<T> = async (lease) => {
        try {
          return await this.fetchAndPopulate(
            key,
            fetcher,
            options,
            clearEpoch,
            keyEpoch,
            { ...publicFetcherMetadata, signal },
            lease,
            evictionBaseline,
            (error) => {
              originRejection = { error }
            }
          )
        } catch (error) {
          workerFailed = true
          workerError = error
          throw error
        }
      }
      const fetchTask: SingleFlightWorker<T> = async (lease) => {
        signal.throwIfAborted()
        // A previous owner may have populated the cache before this acquisition.
        const secondHit = await this.readFromLayers<T>(key, options, 'fresh-only')
        signal.throwIfAborted()
        if (secondHit.found) {
          this.options.metricsCollector.increment('hits')
          return secondHit.value
        }
        return populate(lease)
      }

      this.activeFetchControllers.add(taskController)
      try {
        const coordinator = this.options.singleFlightCoordinator
        if (!coordinator) return await fetchTask()

        const execute = (worker: SingleFlightWorker<T>, waiter: () => Promise<T | undefined>) =>
          coordinator.execute(
            key,
            {
              ...this.resolveSingleFlightOptions(),
              onReleaseError: (error) => {
                releaseFailedAfterWorker = true
                this.options.emitError('single-flight', {
                  key,
                  phase: 'release',
                  degraded: false,
                  error: this.options.formatError(error)
                })
              }
            },
            (lease) => this.withLeaseSignal(lease, taskController, () => worker(lease)),
            waiter
          )
        try {
          return await execute(fetchTask, () => this.waitForFreshValue(key, signal, options, fetchTask, execute))
        } catch (error) {
          // A release failure must not send a failed origin fetch through
          // the unlocked fallback. Revoked leases and cancellations cannot retry either.
          if (
            signal.aborted ||
            error instanceof CacheFailureBackoffError ||
            error instanceof EvictingFetcherError ||
            (!this.options.retryOriginOnSingleFlightError &&
              originRejection !== undefined &&
              Object.is(error, originRejection.error)) ||
            ((backoffDuration !== undefined || releaseFailedAfterWorker) &&
              workerFailed &&
              Object.is(error, workerError)) ||
            error instanceof SingleFlightLeaseLostError ||
            !this.options.isGracefulDegradationEnabled()
          ) {
            throw error
          }

          this.options.metricsCollector.increment('degradedOperations')
          this.options.logger.warn?.('single-flight-coordinator-degraded', {
            key,
            error: this.options.formatError(error)
          })
          this.options.emitError('single-flight', {
            key,
            degraded: true,
            error: this.options.formatError(error)
          })
          return initialMissConfirmed ? await populate() : await fetchTask()
        }
      } finally {
        this.activeFetchControllers.delete(taskController)
      }
    }

    if (this.options.stampedePrevention === false) {
      if (!refreshSignal) return singleFlightTask()
      const abort = () => controller?.abort(refreshSignal.reason)
      refreshSignal.addEventListener('abort', abort, { once: true })
      try {
        return await singleFlightTask()
      } finally {
        refreshSignal.removeEventListener('abort', abort)
      }
    }

    const cancel = (error: Error) => controller?.abort(error)
    return refreshSignal
      ? this.options.stampedeGuard.execute(key, singleFlightTask, cancel, refreshSignal)
      : this.options.stampedeGuard.execute(key, singleFlightTask, cancel)
  }

  private async withLeaseSignal<T>(
    lease: CacheSingleFlightLease | undefined,
    controller: AbortController,
    worker: () => Promise<T>
  ): Promise<T> {
    const signal = lease?.signal
    if (!signal) return worker()

    const abort = () => controller.abort(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    try {
      controller.signal.throwIfAborted()
      return await worker()
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private resolveFailureBackoffDuration(options: CacheGetOptions | undefined): number | undefined {
    return options?.failureBackoff ?? this.options.failureBackoff?.durationMs
  }

  private async waitForFreshValue<T>(
    key: string,
    signal: AbortSignal,
    options: CacheGetOptions | undefined,
    populate: SingleFlightWorker<T>,
    execute: (worker: SingleFlightWorker<T>, waiter: () => Promise<T | undefined>) => Promise<T | undefined>,
    deadline?: number,
    coordinatorRetries = 0
  ): Promise<T | undefined> {
    const timeoutMs = this.options.singleFlightTimeoutMs ?? DEFAULT_SINGLE_FLIGHT_TIMEOUT_MS
    const pollIntervalMs = this.options.singleFlightPollMs ?? DEFAULT_SINGLE_FLIGHT_POLL_MS
    const operationDeadline = deadline ?? Date.now() + timeoutMs
    let nextPollMs = pollIntervalMs

    this.options.metricsCollector.increment('singleFlightWaits')
    this.options.emit('stampede-dedupe', { key })

    while (Date.now() < operationDeadline) {
      signal.throwIfAborted()
      const hit = await this.readFromLayers<T>(key, options, 'fresh-only')
      if (hit.found) {
        this.options.metricsCollector.increment('hits')
        return hit.value
      }
      if (this.resolveFailureBackoffDuration(options) !== undefined) {
        await this.options.failureBackoff?.assertReady(key)
      }
      const remainingMs = operationDeadline - Date.now()
      if (remainingMs <= 0) {
        break
      }
      const delayMs = Math.min(this.jitterSingleFlightPoll(nextPollMs), remainingMs)
      await this.options.sleep(delayMs)
      nextPollMs = Math.min(nextPollMs * SINGLE_FLIGHT_BACKOFF_FACTOR, SINGLE_FLIGHT_MAX_POLL_MS, timeoutMs)
    }

    signal.throwIfAborted()
    if (coordinatorRetries >= 1) {
      throw new Error(`Single-flight wait timed out after ${timeoutMs}ms for key "${key}".`)
    }

    return execute(populate, () =>
      this.waitForFreshValue(key, signal, options, populate, execute, operationDeadline, coordinatorRetries + 1)
    )
  }

  private jitterSingleFlightPoll(delayMs: number): number {
    const jitterRange = delayMs * SINGLE_FLIGHT_BACKOFF_JITTER
    return Math.max(1, Math.round(delayMs - jitterRange + Math.random() * jitterRange * 2))
  }

  private async fetchAndPopulate<T>(
    key: string,
    fetcher: CacheFetcher<T>,
    options: CacheGetOptions | undefined,
    expectedClearEpoch: number,
    expectedKeyEpoch: number,
    fetcherContext: CacheFetcherContext<T>,
    lease?: CacheSingleFlightLease,
    evictionBaseline?: { stored: unknown },
    onOriginRejection?: (error: unknown) => void
  ): Promise<T | undefined> {
    const { signal } = fetcherContext
    signal.throwIfAborted()
    const circuitBreakerOptions = options?.circuitBreaker ?? this.options.circuitBreaker
    const breakerKey = this.resolveCircuitBreakerKey(key, circuitBreakerOptions)
    const backoffDuration = this.resolveFailureBackoffDuration(options)
    const failureBackoff = backoffDuration === undefined ? undefined : this.options.failureBackoff
    const rateLimit = options?.fetcherRateLimit ?? this.options.fetcherRateLimit
    if (failureBackoff && rateLimit) await failureBackoff.assertReady(key)
    this.options.circuitBreakerManager.assertClosed(breakerKey, circuitBreakerOptions)
    if (!failureBackoff) this.options.metricsCollector.increment('fetches')
    const fetchStart = Date.now()
    let fetched: T
    let backoffToken: string | undefined
    let fetcherFailed = false
    let snapshot: EvictionSnapshot | undefined
    const evictionPredicate = options?.evictOnError

    try {
      fetched = await this.options.fetchRateLimiter.schedule(rateLimit, { key, fetcher }, async () => {
        const assertActive = () => {
          if (lease?.isActive() === false && !signal.aborted) {
            throw new SingleFlightLeaseLostError(`Single-flight lease no longer valid for key "${key}".`)
          }
          signal.throwIfAborted()
        }
        assertActive()
        if (failureBackoff) {
          backoffToken = await failureBackoff.begin(key)
          assertActive()
          this.options.metricsCollector.increment('fetches')
        }
        if (evictionPredicate && evictionBaseline) {
          snapshot = await this.readEvictionSnapshot(key, evictionBaseline.stored)
          assertActive()
        }
        try {
          return await fetcher(fetcherContext)
        } catch (error) {
          fetcherFailed = true
          onOriginRejection?.(error)
          throw error
        }
      })
      if (!signal.aborted && lease?.isActive() !== false) this.options.circuitBreakerManager.recordSuccess(breakerKey)
      this.options.logger.debug?.('fetch', { key, durationMs: Date.now() - fetchStart })
    } catch (error) {
      const evictsEntry =
        !signal.aborted &&
        lease?.isActive() !== false &&
        fetcherFailed &&
        evictionPredicate !== undefined &&
        this.shouldEvictOnError(key, evictionPredicate, error)
      if (
        !signal.aborted &&
        lease?.isActive() !== false &&
        !(error instanceof FetchRateLimitError) &&
        !(error instanceof CacheFailureBackoffError)
      ) {
        if (
          !evictsEntry &&
          failureBackoff &&
          backoffDuration !== undefined &&
          backoffToken &&
          !this.options.maintenance.isWriteOutdated(key, expectedClearEpoch, expectedKeyEpoch)
        ) {
          await failureBackoff.record(key, backoffToken, backoffDuration)
        }
        this.options.recordCircuitFailure(key, breakerKey, circuitBreakerOptions, error)
      }
      if (evictsEntry && !signal.aborted && lease?.isActive() !== false) {
        try {
          if (snapshot) {
            await this.evictUnchangedEntry(key, snapshot, expectedClearEpoch, expectedKeyEpoch)
          }
        } catch (evictionError) {
          this.options.emitError('evict-on-error', { key, error: this.options.formatError(evictionError) })
        }
        throw new EvictingFetcherError(error)
      }
      throw error
    }

    // Cancellation is cooperative; an ignoring fetcher can still resolve,
    // but its abandoned result must not populate the cache.
    if (signal.aborted || lease?.isActive() === false) {
      return fetched === null && !this.shouldCacheNullValues(options) ? undefined : fetched
    }

    const writeFence: CacheWriteFence = {
      clearEpoch: expectedClearEpoch,
      keyEpoch: expectedKeyEpoch,
      canStart: lease ? () => lease.isActive() && !signal.aborted : undefined
    }

    if (fetched === undefined || (fetched === null && !this.shouldCacheNullValues(options))) {
      if (!this.shouldNegativeCache(options)) {
        return undefined
      }

      if (this.options.maintenance.isWriteOutdated(key, expectedClearEpoch, expectedKeyEpoch)) {
        this.options.logger.debug?.('skip-negative-store-after-invalidation', {
          key,
          expectedClearEpoch,
          clearEpoch: this.options.maintenance.currentClearEpoch(),
          expectedKeyEpoch,
          keyEpoch: this.options.maintenance.currentKeyEpoch(key)
        })
        return undefined
      }

      await this.options.storeEntry(key, 'empty', null, options, writeFence)
      return undefined
    }

    // Conditional caching: skip storage if shouldCache returns false
    if (options?.shouldCache) {
      try {
        if (!options.shouldCache(fetched)) {
          return fetched
        }
      } catch (error) {
        this.options.logger.warn?.('shouldCache-error', {
          key,
          error: this.options.formatError(error)
        })
        return fetched
      }
    }

    if (this.options.maintenance.isWriteOutdated(key, expectedClearEpoch, expectedKeyEpoch)) {
      this.options.logger.debug?.('skip-store-after-invalidation', {
        key,
        expectedClearEpoch,
        clearEpoch: this.options.maintenance.currentClearEpoch(),
        expectedKeyEpoch,
        keyEpoch: this.options.maintenance.currentKeyEpoch(key)
      })
      return fetched
    }

    if (signal.aborted || lease?.isActive() === false) return fetched

    await this.options.storeEntry(key, 'value', fetched, options, writeFence)
    return fetched
  }

  private shouldEvictOnError(key: string, predicate: (error: unknown) => boolean, error: unknown): boolean {
    try {
      return predicate(error) === true
    } catch (predicateError) {
      this.options.logger.warn?.('evictOnError-error', {
        key,
        error: this.options.formatError(predicateError)
      })
      return false
    }
  }

  private async readEvictionSnapshot(key: string, observed: unknown): Promise<EvictionSnapshot | undefined> {
    const layers = this.options.layers
    if (layers.some((layer) => this.options.shouldSkipLayer(layer))) return undefined

    // Only explicitly process-local layers can use the local write queue for
    // safety. Never issue an unconditional delete to a shared custom backend.
    if (layers.some((layer) => layer.isLocal !== true && !supportsConditionalDelete(layer))) {
      this.options.logger.warn?.('evictOnError-unverifiable-shared-layer', { key })
      return undefined
    }

    try {
      const snapshot: EvictionSnapshot = { locals: [], shared: [] }
      await Promise.all(
        layers.map(async (layer) => {
          if (supportsConditionalDelete(layer)) {
            snapshot.shared.push(await layer[captureConditionalDelete](key))
          } else {
            const stored = layer.getEntry ? await layer.getEntry(key) : await layer.get(key)
            snapshot.locals.push({ layer, stored })
          }
        })
      )
      // The bytes in a compare-and-delete may already be from a replacement
      // inserted after the original read. Do not evict or publish a delete
      // unless every nonempty layer still belongs to the write seen by the fetcher.
      if (
        snapshot.locals.some(({ stored }) => stored !== null && !sameLogicalWrite(observed, stored)) ||
        snapshot.shared.some(
          ({ existed, stored }) => existed && (stored === null || !sameLogicalWrite(observed, stored))
        )
      )
        return undefined
      return snapshot
    } catch (error) {
      this.options.logger.warn?.('evictOnError-snapshot-error', { key, error: this.options.formatError(error) })
      return undefined
    }
  }

  private async evictUnchangedEntry(
    key: string,
    before: EvictionSnapshot,
    clearEpoch?: number,
    keyEpoch?: number
  ): Promise<void> {
    if (!before.locals.some(({ stored }) => stored !== null) && !before.shared.some(({ existed }) => existed)) return

    await this.options.maintenance.runSerializedWrites([key], async () => {
      const isOutdated = () => this.options.maintenance.isWriteOutdated(key, clearEpoch, keyEpoch)
      if (isOutdated()) return
      for (const { layer, stored } of before.locals) {
        if (this.options.shouldSkipLayer(layer)) return
        const current = layer.getEntry ? await layer.getEntry(key) : await layer.get(key)
        if (current !== null && !sameStoredEntry(stored, current)) return
      }
      for (const captured of before.shared) {
        if (isOutdated() || !(await captured.deleteIfUnchanged())) return
      }
      if (isOutdated()) return
      await this.options.evictEntry(
        key,
        before.locals.map(({ layer }) => layer)
      )
    })
  }

  private resolveCircuitBreakerKey(key: string, options: CacheCircuitBreakerOptions | undefined): string {
    if (!options) {
      return `key:${key}`
    }

    if (options.breakerKey) {
      return `custom:${options.breakerKey}`
    }

    if (options.scope === 'shared') {
      return 'scope:shared'
    }

    return `key:${key}`
  }

  runScheduleBackgroundRefresh<T>(
    key: string,
    fetcher: CacheFetcher<T>,
    options?: CacheGetOptions,
    fetcherContext?: FetcherMetadata<T>
  ): void {
    this.scheduleBackgroundRefresh(key, fetcher, options, fetcherContext)
  }

  private scheduleBackgroundRefresh<T>(
    key: string,
    fetcher: CacheFetcher<T>,
    options?: CacheGetOptions,
    fetcherContext: FetcherMetadata<T> = {
      key,
      currentValue: undefined,
      state: 'miss'
    }
  ): void {
    if (
      !shouldStartBackgroundRefresh({
        isDisconnecting: this.options.isDisconnecting(),
        hasRefreshInFlight: this.backgroundRefreshes.has(key)
      })
    ) {
      return
    }

    const clearEpoch = this.options.maintenance.currentClearEpoch()
    const keyEpoch = this.options.maintenance.currentKeyEpoch(key)
    const controller = new AbortController()
    let timeoutError: Error | undefined
    const refresh = (async () => {
      try {
        if (this.resolveFailureBackoffDuration(options) !== undefined) {
          // An advisory read avoids lock and layer round trips during cooldown.
          // beginAttempt still checks atomically after acquiring the lock.
          await this.options.failureBackoff?.assertReady(key)
          controller.signal.throwIfAborted()
        }
        this.options.metricsCollector.increment('refreshes')
        await this.fetchWithGuards(
          key,
          fetcher,
          options,
          clearEpoch,
          keyEpoch,
          false,
          fetcherContext,
          controller.signal
        )
      } catch (error) {
        if (
          error instanceof CacheFailureBackoffError ||
          this.options.isDisconnecting() ||
          (timeoutError && controller.signal.reason === timeoutError)
        )
          return
        this.options.metricsCollector.increment('refreshErrors')
        this.options.logger.warn?.('background-refresh-error', {
          key,
          error: this.options.formatError(error instanceof EvictingFetcherError ? error.original : error)
        })
      }
    })().finally(() => {
      if (this.backgroundRefreshes.get(key) === refresh) {
        this.backgroundRefreshes.delete(key)
      }
    })

    this.backgroundRefreshes.set(key, refresh)
    const timeoutMs = this.options.backgroundRefreshTimeoutMs ?? DEFAULT_BACKGROUND_REFRESH_TIMEOUT_MS
    void this.options
      .withTimeout(refresh, timeoutMs, () => {
        const error = new Error(`Background refresh timed out after ${timeoutMs}ms for key "${key}".`)
        if (!controller.signal.aborted) {
          timeoutError = error
          controller.abort(error)
          this.options.metricsCollector.increment('refreshErrors')
          this.options.logger.warn?.('background-refresh-timeout', {
            key,
            error: this.options.formatError(error)
          })
        }
        return error
      })
      .catch(() => undefined)
  }

  async runApplyFreshReadPolicies<T>(
    key: string,
    hit: {
      found: true
      value: T | null
      stored: unknown
      state: 'fresh' | 'stale-while-revalidate' | 'stale-if-error'
      layerIndex: number
      layerName: string
    },
    options: CacheGetOptions | undefined,
    fetcher?: CacheFetcher<T>
  ): Promise<void> {
    return this.applyFreshReadPolicies(key, hit as Extract<ReadHit<T>, { found: true }>, options, fetcher)
  }

  private async applyFreshReadPolicies<T>(
    key: string,
    hit: Extract<ReadHit<T>, { found: true }>,
    options: CacheGetOptions | undefined,
    fetcher?: CacheFetcher<T>
  ): Promise<void> {
    const plan = planFreshReadPolicies({
      stored: hit.stored,
      hasFetcher: Boolean(fetcher),
      slidingTtl: options?.slidingTtl ?? false,
      refreshAheadMs:
        this.options.resolveLayerMs(hit.layerName, options?.refreshAhead, this.options.refreshAhead, 0) ?? 0
    })

    if (plan.refreshedStored) {
      for (let index = 0; index <= hit.layerIndex; index += 1) {
        const layer = this.options.layers[index]
        if (!layer || this.options.shouldSkipLayer(layer)) {
          continue
        }

        try {
          if (this.options.authoritativeRedis) {
            await hit.extendRedisTtl?.(plan.refreshedStored, plan.refreshedStoredTtl)
          } else {
            await layer.set(key, plan.refreshedStored, plan.refreshedStoredTtl)
          }
        } catch (error) {
          await this.options.handleLayerFailure(layer, 'sliding-ttl', error)
        }
      }
    }

    if (fetcher && plan.shouldScheduleBackgroundRefresh) {
      this.options.scheduleBackgroundRefreshDispatch(
        key,
        fetcher,
        options,
        this.createFetcherContext(key, hit, options)
      )
    }
  }

  private createFetcherContext<T>(
    key: string,
    hit: Extract<ReadHit<T>, { found: true }>,
    options?: CacheGetOptions
  ): FetcherMetadata<T> {
    return {
      key,
      currentValue: hit.value,
      state: hit.state,
      layer: hit.layerName,
      ...(options?.evictOnError && { evictionBaseline: { stored: hit.stored } })
    }
  }

  private resolveSingleFlightOptions(): CacheSingleFlightExecutionOptions {
    return {
      leaseMs: this.options.singleFlightLeaseMs ?? DEFAULT_SINGLE_FLIGHT_LEASE_MS,
      maxHoldMs: this.options.singleFlightMaxHoldMs,
      waitTimeoutMs: this.options.singleFlightTimeoutMs ?? DEFAULT_SINGLE_FLIGHT_TIMEOUT_MS,
      pollIntervalMs: this.options.singleFlightPollMs ?? DEFAULT_SINGLE_FLIGHT_POLL_MS,
      renewIntervalMs: this.options.singleFlightRenewIntervalMs
    }
  }

  private shouldNegativeCache(options?: CacheGetOptions): boolean {
    return options?.negativeCache ?? this.options.negativeCaching ?? false
  }

  private shouldCacheNullValues(options?: CacheGetOptions): boolean {
    return options?.cacheNullValues ?? this.options.cacheNullValues ?? true
  }

  private isNegativeStoredValue(stored: unknown): boolean {
    return isStoredValueEnvelope(stored) && stored.kind === 'empty'
  }
}

function sameLogicalWrite(previous: unknown, current: unknown): boolean {
  const before = isStoredValueEnvelope(previous) ? previous : undefined
  const after = isStoredValueEnvelope(current) ? current : undefined
  if (before?.writeId !== undefined || after?.writeId !== undefined) {
    return (
      typeof before?.writeId === 'string' &&
      before.writeId.length > 0 &&
      before.writeId === after?.writeId &&
      before.kind === after?.kind
    )
  }
  // Legacy values have no write identity. Require an exact match rather
  // than infer that equal user payloads came from the same write.
  return sameStoredEntry(previous, current)
}

function sameStoredEntry(previous: unknown, current: unknown): boolean {
  if (Object.is(previous, current)) return true
  try {
    return serializeKeyPart(previous) === serializeKeyPart(current)
  } catch {
    // A custom serializer may return values that cannot be compared safely.
    return false
  }
}
