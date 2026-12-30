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
   * Maximum number of keys in flight. Above it, `execute` throws for keys that
   * are not already in flight. Defaults to 10,000.
   */
  maxInFlight?: number
  /**
   * Maximum milliseconds a caller waits for a task before it gets a timeout
   * error. A timed-out task counts toward `maxInFlight` until it settles, but a
   * retry for the same key can start if there is room. Defaults to no timeout.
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

  /** Detaches a timed-out key, so a retry can start. */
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
    const timeoutMs = this.entryTimeoutMs
    if (!timeoutMs && !waiterSignal) return entry.promise

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        waiterSignal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (!waiterSignal) return
        if (entry.references > 1) {
          // Another caller still needs this task, so only stop waiting for it.
          cleanup()
          reject(waiterSignal.reason)
        } else {
          // Nobody else waits, so cancel the task. Detach it first, so new callers do
          // not join it, but keep waiting until it settles.
          if (this.inFlight.get(key) === entry) this.detachTimedOutEntry(key, entry)
          entry.cancel?.(waiterSignal.reason)
        }
      }
      if (timeoutMs) {
        timer = setTimeout(() => {
          cleanup()
          entry.timeoutError ??= new Error(
            `StampedeGuard: task for key "${key.slice(0, 64)}${key.length > 64 ? '...' : ''}" timed out after ${timeoutMs}ms.`
          )
          // Other waiters keep their own deadline. New callers must not join this task.
          this.detachTimedOutEntry(key, entry)
          reject(entry.timeoutError)
        }, timeoutMs)
      }
      waiterSignal?.addEventListener('abort', onAbort, { once: true })
      entry.promise.then(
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

  private releaseEntry(key: string, entry: InFlightEntry): void {
    entry.references -= 1
    const current = this.inFlight.get(key)
    if (entry.references !== 0) return

    if (entry.settled) {
      if (current === entry) this.inFlight.delete(key)
      return
    }

    if (entry.timeoutError) {
      // The last waiter left, so cancel the timed-out task.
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
