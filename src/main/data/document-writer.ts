import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeFileAtomically } from './atomic-write.js'
import type { DocumentCodec } from './JsonStore.js'

/**
 * When a store's document is written, in which order, and who hears that it was not.
 *
 * Shared by `JsonStore` and `SettingsStore`, which each had a copy of it with the same two faults:
 *
 *   - **A failed write counted as a success.** It was logged and the promise resolved, so clearing on
 *     exit removed its note over a history still on disk, and a backup sealed the state from before.
 *     Now `flush` rejects. Only its own promise does: the queue keeps a caught twin, so the next write
 *     runs whatever became of this one.
 *   - **Steady changes were never written.** Every change restarted the timer, so one every 100 ms
 *     postponed the write for as long as they kept coming. `MAX_WRITE_DELAY_MS` bounds that.
 */

/** How long to wait after a change for the next one, unless a store says otherwise. */
export const WRITE_DEBOUNCE_MS = 250

/** The longest a change waits for its write while others keep arriving. */
export const MAX_WRITE_DELAY_MS = 2_000

export interface DocumentWriterOptions {
  readonly filePath: string
  readonly codec: DocumentCodec
  /** The document as the file gets it, asked for when a write is queued. */
  readonly snapshot: () => unknown
  /** What the log calls the store. */
  readonly name: string
  /** Milliseconds to coalesce writes; 0 writes on every change. */
  readonly debounceMs?: number
}

export class DocumentWriter {
  readonly #options: DocumentWriterOptions
  readonly #debounceMs: number
  #queue: Promise<void> = Promise.resolve()
  /** Restarted by every change. */
  #quiet: ReturnType<typeof setTimeout> | null = null
  /** Started by the first change since the last write, and by no other. */
  #deadline: ReturnType<typeof setTimeout> | null = null
  #failed = false
  /** Changes scheduled so far, and how many of them the last successful write carried. */
  #changes = 0
  #written = 0

  constructor(options: DocumentWriterOptions) {
    this.#options = options
    this.#debounceMs = options.debounceMs ?? WRITE_DEBOUNCE_MS
  }

  /**
   * True while a change is missing on the disk because the last write failed.
   *
   * Not for every failed write: a flush of an unchanged document can fail as well, a lock's for
   * instance, and then the file already holds everything there is to lose.
   */
  get failed(): boolean {
    return this.#failed && this.#written < this.#changes
  }

  /** Writes soon: once the changes pause, and at the latest `MAX_WRITE_DELAY_MS` after the first. */
  schedule(): void {
    const write = (): void => {
      // Nobody waits for this one. It is logged below, `failed` says so, and the next write carries
      // the whole document again.
      this.flush().catch(() => undefined)
    }
    this.#changes += 1
    if (this.#debounceMs === 0) {
      write()
      return
    }
    if (this.#quiet !== null) clearTimeout(this.#quiet)
    this.#quiet = setTimeout(write, this.#debounceMs)
    // Never shorter than the debounce: a store that asks for a minute means a minute.
    this.#deadline ??= setTimeout(write, Math.max(MAX_WRITE_DELAY_MS, this.#debounceMs))
  }

  /** Forgets a scheduled write. One already queued still runs. */
  cancel(): void {
    if (this.#quiet !== null) clearTimeout(this.#quiet)
    if (this.#deadline !== null) clearTimeout(this.#deadline)
    this.#quiet = null
    this.#deadline = null
  }

  /** Writes the document as it is now. Resolves once it is on disk, rejects when it is not. */
  flush(): Promise<void> {
    this.cancel()
    const { filePath, codec, name } = this.#options
    const snapshot = this.#options.snapshot()
    const changes = this.#changes
    return this.enqueue(async () => {
      try {
        await mkdir(dirname(filePath), { recursive: true })
        const bytes = await codec.encode(snapshot)
        // A crash mid-write leaves the previous file intact instead of a
        // truncated one. See `atomic-write.ts`.
        await writeFileAtomically(filePath, bytes, { mode: 0o600 })
        this.#failed = false
        this.#written = changes
      } catch (error) {
        this.#failed = true
        console.error(`[${name}] write to ${filePath} failed:`, error)
        throw error
      }
    })
  }

  /** Runs `task` after every write queued so far; a failure is the caller's, not the queue's. */
  enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(task)
    this.#queue = run.catch(() => undefined)
    return run
  }

  /** Settles once everything queued so far has run, however it ended. */
  whenIdle(): Promise<void> {
    return this.#queue
  }
}
