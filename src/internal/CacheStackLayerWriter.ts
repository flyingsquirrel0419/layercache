import type { CacheLayer, CacheLayerSetManyEntry, CacheWriteOptions, LayerTtlMap } from '../types'
import { createInstanceId } from './CacheKeySerialization'
import type { CacheStackMaintenance } from './CacheStackMaintenance'
import type { AtomicRedisWriter } from './RedisTagIndexAuthority'
import { createStoredValueEnvelope, remainingStoredTtlMs } from './StoredValue'

export type CacheWriteKind = 'value' | 'empty'

interface CacheStackLayerWriterOptions {
  layers: CacheLayer[]
  atomicRedisWriter?: AtomicRedisWriter
  maintenance: CacheStackMaintenance
  shouldSkipLayer: (layer: CacheLayer) => boolean
  shouldWriteBehind: (layer: CacheLayer) => boolean
  handleLayerFailure: (layer: CacheLayer, operation: string, error: unknown) => Promise<void>
  enqueueWriteBehind: (operation: () => Promise<void>) => Promise<void>
  resolveFreshTtl: (
    key: string,
    layerName: string,
    kind: CacheWriteKind,
    options: CacheWriteOptions | undefined,
    fallbackTtl: number | undefined,
    value: unknown
  ) => number | undefined
  resolveLayerMs: (
    layerName: string,
    override: number | LayerTtlMap | undefined,
    globalDefault?: number | LayerTtlMap,
    fallback?: number
  ) => number | undefined
  globalStaleWhileRevalidate: number | LayerTtlMap | undefined
  globalStaleIfError: number | LayerTtlMap | undefined
  writePolicy: 'strict' | 'best-effort' | undefined
  onWriteFailures: (context: { key: string; action: string }, failures: unknown[]) => void
}

interface LayerBatchEntry {
  key: string
  value: unknown
  options?: CacheWriteOptions
}

interface LayerBatchOutcome {
  clearEpoch: number
  entryEpochs: Map<string, number>
  acknowledgedEntries?: ReadonlySet<LayerBatchEntry>
  failure?: { error: unknown }
}

export interface CacheWriteFence {
  clearEpoch: number
  keyEpoch: number
  canStart?: () => boolean
}

export class CacheStackLayerWriter {
  constructor(private readonly options: CacheStackLayerWriterOptions) {}

  async writeAcrossLayers(
    key: string,
    kind: CacheWriteKind,
    value: unknown,
    writeOptions?: CacheWriteOptions,
    fence?: CacheWriteFence,
    writeId = createInstanceId(),
    onLayerWriteAcknowledged?: (layer: CacheLayer) => void,
    fromOrigin = false
  ): Promise<boolean> {
    const now = Date.now()
    const clearEpoch = fence?.clearEpoch ?? this.options.maintenance.currentClearEpoch()
    const keyEpoch = fence?.keyEpoch ?? this.options.maintenance.currentKeyEpoch(key)
    const canStart = fence?.canStart
    // Deferred writes can run after the coordinator releases the lease.
    const shouldDefer = (layer: CacheLayer) => !canStart && this.options.shouldWriteBehind(layer)
    const immediateOperations: Array<() => Promise<void>> = []
    const deferredOperations: Array<{ layer: CacheLayer; operation: () => Promise<void> }> = []

    let acknowledged = false
    const recoveredFailures: unknown[] = []
    const atomicWrite = this.options.atomicRedisWriter
    for (const layer of this.options.layers) {
      const operation = async () => {
        if (this.options.maintenance.isWriteOutdated(key, clearEpoch, keyEpoch)) {
          return
        }
        if (this.options.shouldSkipLayer(layer)) {
          return
        }

        const entry = this.buildLayerSetEntry(layer, key, kind, value, writeOptions, now, writeId)
        if (canStart?.() === false) return
        try {
          if (atomicWrite) {
            acknowledged = await atomicWrite(
              entry.key,
              entry.value,
              entry.ttl,
              writeOptions?.tags,
              () => canStart?.() !== false && !this.options.maintenance.isWriteOutdated(key, clearEpoch, keyEpoch)
            )
          } else {
            await layer.set(entry.key, entry.value, entry.ttl)
            acknowledged = true
            onLayerWriteAcknowledged?.(layer)
          }
        } catch (error) {
          await this.options.handleLayerFailure(layer, 'write', error)
          if (!atomicWrite) recoveredFailures.push(error)
        }
      }

      if (shouldDefer(layer)) {
        deferredOperations.push({ layer, operation })
      } else {
        immediateOperations.push(operation)
      }
    }

    const immediateLayers = this.options.layers.filter(
      (layer) => !this.options.shouldSkipLayer(layer) && !shouldDefer(layer)
    )
    const committed = await this.options.maintenance.runFencedWrite(
      key,
      clearEpoch,
      keyEpoch,
      () =>
        this.executeLayerOperations(immediateOperations, { key, action: kind === 'empty' ? 'negative-set' : 'set' }),
      () => (atomicWrite && !acknowledged ? Promise.resolve() : this.deleteFromLayers(key, immediateLayers)),
      canStart
    )
    const acceptedDeferred = deferredOperations.filter(({ layer }) => !this.options.shouldSkipLayer(layer))
    await Promise.all(
      acceptedDeferred.map(({ layer, operation }) =>
        this.options.enqueueWriteBehind(async () => {
          await this.options.maintenance.runFencedWrite(key, clearEpoch, keyEpoch, operation, () =>
            this.deleteFromLayers(key, [layer])
          )
        })
      )
    )
    if (!committed || atomicWrite) return committed && acknowledged
    if (this.options.maintenance.isWriteOutdated(key, clearEpoch, keyEpoch)) return false
    const context = { key, action: kind === 'empty' ? 'negative-set' : 'set' }
    if (recoveredFailures.length > 0) this.options.onWriteFailures(context, recoveredFailures)
    if (acknowledged || acceptedDeferred.length > 0) return true
    if (canStart?.() === false) return false
    const failure = new AggregateError(recoveredFailures, `${context.action} failed for every cache layer`)
    if (recoveredFailures.length === 0) this.options.onWriteFailures(context, [failure])
    if (!fromOrigin) throw failure
    return false
  }

  private async deleteFromLayers(key: string, layers: CacheLayer[]): Promise<void> {
    await Promise.all(
      layers.map(async (layer) => {
        try {
          await layer.delete(key)
        } catch (error) {
          await this.options.handleLayerFailure(layer, 'stale-write-cleanup', error)
        }
      })
    )
  }

  async writeBatch(entries: LayerBatchEntry[]): Promise<LayerBatchOutcome> {
    const now = Date.now()
    const clearEpoch = this.options.maintenance.currentClearEpoch()
    const entryEpochs = new Map(
      entries.map((entry) => [entry.key, this.options.maintenance.currentKeyEpoch(entry.key)])
    )
    const entriesByLayer = new Map<CacheLayer, CacheLayerSetManyEntry[]>()
    const atomicWrite = this.options.atomicRedisWriter
    const entryByLayerEntry = new Map<CacheLayerSetManyEntry, LayerBatchEntry>()
    const acknowledgedEntries = new Set<LayerBatchEntry>()
    const recoveredFailures: unknown[] = []
    const immediateOperations: Array<() => Promise<void>> = []
    const deferredOperations: Array<{ entries: CacheLayerSetManyEntry[]; operation: () => Promise<void> }> = []

    for (const entry of entries) {
      const writeId = createInstanceId()
      for (const layer of this.options.layers) {
        if (this.options.shouldSkipLayer(layer)) {
          continue
        }

        const layerEntry = this.buildLayerSetEntry(layer, entry.key, 'value', entry.value, entry.options, now, writeId)
        const bucket = entriesByLayer.get(layer) ?? []
        bucket.push(layerEntry)
        entryByLayerEntry.set(layerEntry, entry)
        entriesByLayer.set(layer, bucket)
      }
    }

    for (const [layer, layerEntries] of entriesByLayer.entries()) {
      const operation = async () => {
        if (clearEpoch !== this.options.maintenance.currentClearEpoch()) {
          return
        }
        const activeEntries = layerEntries.filter(
          (entry) => (entryEpochs.get(entry.key) ?? 0) === this.options.maintenance.currentKeyEpoch(entry.key)
        )
        if (activeEntries.length === 0) {
          return
        }
        const layerAcknowledged = new Set<LayerBatchEntry>()
        const acknowledge = (entry: CacheLayerSetManyEntry) => {
          const original = entryByLayerEntry.get(entry)
          if (original) {
            acknowledgedEntries.add(original)
            layerAcknowledged.add(original)
          }
        }
        let failure: { error: unknown } | undefined
        try {
          if (atomicWrite) {
            // Preserve order for duplicate keys and commit each value/tag pair independently.
            for (const entry of activeEntries) {
              const original = entryByLayerEntry.get(entry)
              if (!original) continue
              const committed = await atomicWrite(
                entry.key,
                entry.value,
                entry.ttl,
                original.options?.tags,
                () => !this.options.maintenance.isWriteOutdated(entry.key, clearEpoch, entryEpochs.get(entry.key))
              )
              if (committed) acknowledge(entry)
            }
          } else if (layer.setMany) {
            await layer.setMany(activeEntries)
            for (const entry of activeEntries) acknowledge(entry)
          } else {
            // Wait for every per-entry operation before reporting partial acknowledgment.
            const results = await Promise.allSettled(
              activeEntries.map(async (entry) => {
                await layer.set(entry.key, entry.value, entry.ttl)
                acknowledge(entry)
              })
            )
            const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
            if (rejected) throw rejected.reason
          }
        } catch (error) {
          try {
            await this.options.handleLayerFailure(layer, 'write', error)
            if (!atomicWrite) recoveredFailures.push(error)
          } catch (reportedError) {
            if (!atomicWrite) throw reportedError
            failure = { error: reportedError }
          }
        }

        // Clean up acknowledged writes even if a later entry failed. An
        // unattempted, timed-out, or rejected entry isn't ours to delete.
        try {
          const staleKeys = new Set<string>()
          for (const entry of activeEntries) {
            if (atomicWrite) {
              const original = entryByLayerEntry.get(entry)
              if (!original || !layerAcknowledged.has(original)) continue
            }
            if (this.options.maintenance.isWriteOutdated(entry.key, clearEpoch, entryEpochs.get(entry.key))) {
              staleKeys.add(entry.key)
            }
          }
          if (staleKeys.size > 0) await this.deleteKeysFromLayer([...staleKeys], layer)
        } catch (cleanupError) {
          if (!failure) throw cleanupError
        }
        if (failure) throw failure.error
      }

      if (this.options.shouldWriteBehind(layer)) {
        deferredOperations.push({ entries: layerEntries, operation })
      } else {
        immediateOperations.push(operation)
      }
    }

    const keys = entries.map((entry) => entry.key)
    const writeImmediate = () => this.executeLayerOperations(immediateOperations, { key: 'batch', action: 'mset' })
    if (atomicWrite) {
      try {
        await this.options.maintenance.runSerializedWrites(keys, writeImmediate)
        return { clearEpoch, entryEpochs, acknowledgedEntries }
      } catch (error) {
        // An atomic batch stops at the first failure, but earlier entries
        // already committed. Send their normal notifications before rejecting.
        return { clearEpoch, entryEpochs, acknowledgedEntries, failure: { error } }
      }
    }
    await this.options.maintenance.runSerializedWrites(keys, writeImmediate)
    await Promise.all(
      deferredOperations.map(async ({ entries: queuedEntries, operation }) => {
        await this.options.enqueueWriteBehind(async () => {
          await this.options.maintenance.runSerializedWrites(keys, operation)
        })
        for (const entry of queuedEntries) {
          const original = entryByLayerEntry.get(entry)
          if (original) acknowledgedEntries.add(original)
        }
      })
    )
    const context = { key: 'batch', action: 'mset' }
    if (recoveredFailures.length > 0) this.options.onWriteFailures(context, recoveredFailures)
    const currentEntries = entries.filter(
      (entry) => !this.options.maintenance.isWriteOutdated(entry.key, clearEpoch, entryEpochs.get(entry.key))
    )
    if (currentEntries.length > 0 && !currentEntries.some((entry) => acknowledgedEntries.has(entry))) {
      const failure = new AggregateError(recoveredFailures, 'mset failed for every cache layer')
      if (recoveredFailures.length === 0) this.options.onWriteFailures(context, [failure])
      return { clearEpoch, entryEpochs, acknowledgedEntries, failure: { error: failure } }
    }
    return { clearEpoch, entryEpochs, acknowledgedEntries }
  }

  private async deleteKeysFromLayer(keys: string[], layer: CacheLayer): Promise<void> {
    await Promise.all(keys.map((key) => this.deleteFromLayers(key, [layer])))
  }

  private async executeLayerOperations(
    operations: Array<() => Promise<void>>,
    context: { key: string; action: string }
  ): Promise<void> {
    if (this.options.writePolicy !== 'best-effort') {
      await Promise.all(operations.map((operation) => operation()))
      return
    }

    const results = await Promise.allSettled(operations.map((operation) => operation()))
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length === 0) {
      return
    }

    this.options.onWriteFailures(
      context,
      failures.map((failure) => failure.reason)
    )

    // Rejected operations retain the selected write policy. Recovered failures
    // and skipped writes are accounted for separately by the caller.
    if (failures.length === operations.length) {
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        `${context.action} failed for every cache layer`
      )
    }
  }

  private buildLayerSetEntry(
    layer: CacheLayer,
    key: string,
    kind: CacheWriteKind,
    value: unknown,
    writeOptions: CacheWriteOptions | undefined,
    now: number,
    writeId: string
  ): CacheLayerSetManyEntry {
    const freshTtl = this.options.resolveFreshTtl(key, layer.name, kind, writeOptions, layer.defaultTtl, value)
    const staleWhileRevalidate = this.options.resolveLayerMs(
      layer.name,
      writeOptions?.staleWhileRevalidate,
      this.options.globalStaleWhileRevalidate
    )
    const staleIfError = this.options.resolveLayerMs(
      layer.name,
      writeOptions?.staleIfError,
      this.options.globalStaleIfError
    )
    const payload = createStoredValueEnvelope({
      kind,
      value,
      writeId,
      freshTtlMs: freshTtl,
      staleWhileRevalidateMs: staleWhileRevalidate,
      staleIfErrorMs: staleIfError,
      now
    })
    const ttl = remainingStoredTtlMs(payload, now) ?? freshTtl
    return {
      key,
      value: payload,
      ttl
    }
  }
}
