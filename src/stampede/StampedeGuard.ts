interface InFlightEntry<T = unknown> {
  promise: Promise<T>
  references: number
  settled: boolean
  timedOut: boolean
  timeoutError?: Error
  cancel?: (reason: Error) => void
}

interface StampedeGuardOptions {
  /**
   * Maximum number of concurrent in-flight keys. When exceeded, new `execute`
   * calls for keys that are not already in-flight will throw immediately.
   * Defaults to 10 000.
   */
  maxInFlight?: number
  /**
   * Maximum milliseconds each caller waits for a single in-flight task before
   * rejecting with a timeout error. Timed-out tasks remain counted against
   * maxInFlight until they settle, while same-key retries may start when capacity
   * remains. Defaults to no timeout.
   */
  entryTimeoutMs?: number
  /** Called once when an underlying task first exceeds entryTimeoutMs. */
  onEntryTimeout?: (key: string) => void
}

export class StampedeGuard {
  private readonly inFlight = new Map<string, InFlightEntry>()
  private readonly maxInFlight: number
  private readonly entryTimeoutMs: number | undefined
  private readonly onEntryTimeout: ((key: string) => void) | undefined
  private activeTasks = 0

  constructor(options: StampedeGuardOptions = {}) {
    this.maxInFlight = options.maxInFlight ?? 10_000
    this.entryTimeoutMs = options.entryTimeoutMs
    this.onEntryTimeout = options.onEntryTimeout
  }

  /**
   * Deduplicates concurrent work for the same key in this process.
   */
  async execute<T>(
    key: string,
    task: () => Promise<T>,
    cancel?: (reason: Error) => void,
    waiterSignal?: AbortSignal
  ): Promise<T> {
    waiterSignal?.throwIfAborted()
    const existing = this.inFlight.get(key) as InFlightEntry<T> | undefined
    if (existing) {
      existing.references += 1
      try {
        return await this.waitForEntry(key, existing, waiterSignal)
      } finally {
        this.releaseEntry(key, existing)
      }
    }

    if (this.activeTasks >= this.maxInFlight) {
      throw new Error(
        `StampedeGuard: in-flight limit of ${this.maxInFlight} exceeded. Rejecting new key to prevent memory exhaustion.`
      )
    }

    const taskPromise = Promise.resolve().then(task)
    const entry: InFlightEntry<T> = {
      promise: taskPromise,
      references: 1,
      settled: false,
      timedOut: false,
      cancel
    }
    this.activeTasks += 1
    this.inFlight.set(key, entry)
    void taskPromise.then(
      () => this.settleEntry(key, entry),
      () => this.settleEntry(key, entry)
    )

    try {
      return await this.waitForEntry(key, entry, waiterSignal)
    } finally {
      this.releaseEntry(key, entry)
    }
  }

  /** Detaches a timed-out key so a safe, generation-fenced retry can start. */
  releaseTimedOut(key: string): void {
    const entry = this.inFlight.get(key)
    if (!entry || entry.timedOut) return
    this.detachTimedOutEntry(key, entry)
  }

  private detachTimedOutEntry(key: string, entry: InFlightEntry): void {
    if (entry.timedOut || this.inFlight.get(key) !== entry) return
    entry.timedOut = true
    this.inFlight.delete(key)
    this.onEntryTimeout?.(key)
  }

  private waitForEntry<T>(key: string, entry: InFlightEntry<T>, waiterSignal?: AbortSignal): Promise<T> {
    const promise = this.entryTimeoutMs
      ? this.withTimeout(key, entry, entry.promise, this.entryTimeoutMs)
      : entry.promise
    if (!waiterSignal) return promise

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (entry.references > 1) {
          // A background refresh can stop waiting without cancelling a joined foreground read.
          reject(waiterSignal.reason)
        } else {
          // Keep a lone background refresh tracked until its task observes cancellation/settles.
          // New callers must not join work whose controller has already been aborted.
          if (this.inFlight.get(key) === entry) this.detachTimedOutEntry(key, entry)
          entry.cancel?.(waiterSignal.reason)
        }
      }
      waiterSignal.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => waiterSignal.removeEventListener('abort', onAbort)
      promise.then(
        (value) => {
          cleanup()
          resolve(value)
        },
        (error: unknown) => {
          cleanup()
          reject(error)
        }
      )
    })
  }

  private withTimeout<T>(key: string, entry: InFlightEntry<T>, promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.timeoutError ??= new Error(
          `StampedeGuard: task for key "${key.slice(0, 64)}${key.length > 64 ? '...' : ''}" timed out after ${timeoutMs}ms.`
        )
        // Existing waiters keep their own deadline; new callers must not join this task.
        this.detachTimedOutEntry(key, entry)
        reject(entry.timeoutError)
      }, timeoutMs)

      promise.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error: unknown) => {
          clearTimeout(timer)
          reject(error)
        }
      )
    })
  }

  private releaseEntry(key: string, entry: InFlightEntry): void {
    entry.references -= 1
    const current = this.inFlight.get(key)
    if (entry.references !== 0) return

    if (entry.settled) {
      if (current === entry) this.inFlight.delete(key)
      return
    }

    if (entry.timeoutError) {
      // Detachment allows retries, but only the last waiter can cancel the old task.
      entry.cancel?.(entry.timeoutError)
    }
  }

  private settleEntry(key: string, entry: InFlightEntry): void {
    entry.settled = true
    this.activeTasks -= 1
    if (entry.references === 0 && this.inFlight.get(key) === entry) {
      this.inFlight.delete(key)
    }
  }
}
