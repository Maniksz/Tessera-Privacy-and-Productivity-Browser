import { FilterEngine } from './FilterEngine.js'
import { FilterListStore, type RefreshOutcome } from './FilterListStore.js'
import { holdMainFrameRequests } from './RequestPipeline.js'
import type { SettingsSnapshot } from '@shared/settings/definitions.js'
// The wire type, derived from the schema the contract validates against — so what this returns and
// what crosses the boundary cannot drift apart.
import type { FilterStatus } from '@shared/filters/status.js'

/**
 * Keeps the blocker's rules in step with the user's list of lists.
 *
 * The engine and the on-disk cache each existed and were tested; nothing joined them to the setting
 * that says which lists to use. This does, and it is the piece with the interesting failure modes:
 *
 *   - **Startup waits for neither the network nor the disk.** The first window opens while the cached
 *     lists are still being compiled, and the rules are replaced again only if a refresh brought
 *     something new.
 *     Awaiting a download before the first window would make a slow connection look like a slow
 *     browser and an offline start look like a broken one; awaiting the compile spent the better part
 *     of a second on a blank screen at every launch. What must not slip through in the meantime is the
 *     first *page*, and that is held in the pipeline — see `holdMainFrameRequests`.
 *   - **A failed download must never leave the blocker empty.** `FilterListStore.refresh` keeps the
 *     previous copy on disk when a fetch fails, and this only ever calls `replaceLists` with what
 *     `load` actually returned — so the worst case is stale rules, never none.
 *   - **A download that failed is tried again.** The one at startup can meet a network that is not there
 *     yet, and with nothing cached that would be a whole session without a blocker. See
 *     `RETRY_DELAYS_MS`.
 *   - **A list the user removes has to stop applying**, which means recompiling on a settings change
 *     rather than only at startup.
 *
 * One engine for every session, including private ones. The rules are a property of the user's
 * configuration, not of a window, and a private window that blocked less than a normal one would be
 * both surprising and a way to tell the two apart from the outside.
 */

/**
 * How long to wait after each failed download before the next attempt; the last wait then repeats.
 *
 * Short at first, for a network that comes up a moment after the browser. Hourly in the end, because each
 * attempt is a request to a third party and an address that no longer exists will not come back sooner.
 */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000, 3_600_000]

/** Runs `run` once after `ms` without keeping the process alive for it. Returns what cancels it. */
export function laterUnheld(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms)
  timer.unref()
  return () => clearTimeout(timer)
}

export interface FilterSubscriptionOptions {
  /** `join(cacheDir(), FILTER_LIST_CACHE_DIRNAME)` at the call site. */
  readonly directory: string
  /**
   * Downloads one list body.
   *
   * `networkFetch` at the call site — Electron's `net.fetch` once the proxy rule is applied, refused
   * where the kill switch would refuse a page — never Node's global. A list is fetched over the same
   * network stack as the pages it protects: the same proxy rule, the same DNS — including secure
   * DNS — and the same certificate store. Node's fetch would quietly bypass all of it, and the one
   * request per list per five days is precisely the request a user has configured a proxy for.
   */
  readonly fetchList: (url: string) => Promise<string>
  readonly getSettings: () => SettingsSnapshot
  /** The user's own rules as one list body; `UserRuleStore.enabledText`. */
  readonly userRules?: () => string
  /** Injected in tests so expiry does not depend on when the test ran. */
  readonly now?: () => number
  readonly maxAgeMs?: number
  /** The timer behind a retry; `laterUnheld` unless a test runs it by hand. */
  readonly later?: (ms: number, run: () => void) => () => void
}

export class FilterSubscription {
  readonly #store: FilterListStore
  readonly #engine: FilterEngine
  readonly #getSettings: () => SettingsSnapshot
  readonly #userRules: () => string
  /** The lists whose text is in the engine; fewer than were configured if some could not be read. */
  #loadedUrls: readonly string[] = []
  #lastRefresh: readonly RefreshOutcome[] | null = null
  readonly #later: (ms: number, run: () => void) => () => void
  #cancelRetry: (() => void) | null = null
  /** Retries since the last refresh somebody asked for: the position in `RETRY_DELAYS_MS`. */
  #retries = 0

  /**
   * The selection the engine's rules were compiled from; `null` until the first compile.
   *
   * Not `[]` to begin with: that is a real selection — the blocker switched off — and it has to be
   * compiled once like any other, because that first compile is also what gives the hold back.
   */
  #compiledFor: readonly string[] | null = null

  /**
   * The refresh currently running, so a second one waits rather than joining in.
   *
   * Two refreshes at once corrupt the cache, and reaching that state is trivial rather than exotic:
   * `start()` kicks one off in the background on purpose, and a user who changes their lists a second
   * later starts another. Both read the manifest, both decide what to prune from what they read, and
   * whichever finishes second deletes files the first had just written and then overwrites the manifest
   * that named them. The visible result is a blocker that has fewer lists than it downloaded, with
   * nothing anywhere saying why.
   *
   * Chained rather than coalesced, because the second caller's list configuration may differ from the
   * first's — dropping their refresh would silently ignore the change they just made.
   *
   * The compile `start()` does is a link in the same chain. Beside it, a refresh asked for while the
   * cache is still being read could finish first, and the older text would then be compiled over the
   * newer with nothing afterwards to put it right.
   */
  #inFlight: Promise<unknown> = Promise.resolve()

  /**
   * Given back after the first compile, and taken here rather than in `start()`.
   *
   * The pipeline holds top-level navigations until it arrives, so the moment the hold is taken has to
   * be the moment there is a subscription that intends to compile — not a tick later, by which time
   * the first window may already have asked for a page. See `holdMainFrameRequests`.
   */
  #releaseHold: (() => void) | null = holdMainFrameRequests()

  constructor(options: FilterSubscriptionOptions) {
    this.#getSettings = options.getSettings
    this.#userRules = options.userRules ?? ((): string => '')
    this.#later = options.later ?? laterUnheld
    this.#store = new FilterListStore({
      directory: options.directory,
      fetchList: options.fetchList,
      // `now` is required by the store rather than defaulted there, on purpose — so the default is
      // chosen here, once, where it is visible.
      now: options.now ?? ((): number => Date.now()),
      ...(options.maxAgeMs === undefined ? {} : { maxAgeMs: options.maxAgeMs })
    })
    // Empty to begin with, and that is why `installRequestPipeline` may be handed it immediately: an
    // engine with no rules matches nothing, so the pipeline is correct before the first list arrives
    // rather than being switched on later.
    this.#engine = new FilterEngine({
      lists: [],
      getSettings: options.getSettings,
      userRules: this.#userRules()
    })
  }

  /** Handed to `installRequestPipeline`. Never replaced, so no session has to be re-prepared. */
  get engine(): FilterEngine {
    return this.#engine
  }

  /**
   * Compiles whatever is cached, then refreshes in the background.
   *
   * The two halves are deliberately not awaited together, and the caller awaits neither: `load` is a
   * disk read of a few hundred milliseconds, the refresh may take seconds or never finish at all, and
   * the first window must not be behind either of them.
   */
  async start(): Promise<void> {
    await this.#enqueue(() => this.#compileFromCache())
    void this.refresh()
  }

  /**
   * Fetches what is missing or stale, and recompiles if that changed anything.
   *
   * Returns the per-list outcomes so a settings page can say "one of four could not be downloaded"
   * instead of leaving the user to guess why a site still shows adverts.
   */
  refresh(): Promise<readonly RefreshOutcome[]> {
    // The configured lists are read *inside* the chained work rather than here, so a refresh queued
    // behind another one uses the settings as they are when it runs rather than as they were when it
    // was asked for.
    return this.#enqueue(() => {
      this.#retries = 0
      return this.#refreshNow()
    })
  }

  /** Runs `work` once everything queued before it has settled. See `#inFlight`. */
  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#inFlight.then(work)
    // `catch` on the chain, not on what is returned: a failed refresh must not stop the next one, and
    // the caller still gets the rejection.
    this.#inFlight = next.catch(() => undefined)
    return next
  }

  async #refreshNow(): Promise<readonly RefreshOutcome[]> {
    this.#cancelRetry?.()
    this.#cancelRetry = null
    const urls = this.#configuredLists()
    let outcomes: readonly RefreshOutcome[]
    try {
      outcomes = await this.#store.refresh(urls)
    } catch (error) {
      this.#retryLater('the lists could not be refreshed', String(error))
      throw error
    }
    this.#lastRefresh = outcomes
    const failed = outcomes.filter(({ status }) => status === 'failed')
    if (failed.length > 0) {
      this.#retryLater(
        `${String(failed.length)} of ${String(urls.length)} lists could not be downloaded`,
        [...new Set(failed.map(({ reason }) => reason))].join(', ')
      )
    }
    // Compiling is a hundred and more milliseconds on the main process's own thread, and the refresh
    // after `start()` lands while the first pages load — so not for text the engine already holds.
    //
    // `fresh` alone does not say the engine holds it: `load` leaves out a list it could not read, and
    // one unlucky read at startup would otherwise go unrepaired until that list expired, days later.
    const newText = outcomes.some(
      ({ url, status }) =>
        status === 'fetched' || (status === 'fresh' && !this.#loadedUrls.includes(url))
    )
    if (newText || this.#selectionChanged()) await this.#compileFromCache()
    return outcomes
  }

  /** Lists already downloaded count as fresh, so the next attempt asks only for the ones that failed. */
  #retryLater(problem: string, reason: string): void {
    const delay = RETRY_DELAYS_MS[Math.min(this.#retries, RETRY_DELAYS_MS.length - 1)]!
    this.#retries += 1
    console.warn(`[filters] ${problem}, next attempt in ${String(delay / 1000)} s:`, reason)
    this.#cancelRetry = this.#later(delay, () => {
      // A failure has been logged and has set the next attempt by the time it arrives here.
      this.#enqueue(() => this.#refreshNow()).catch(() => undefined)
    })
  }

  /**
   * Whether the lists to use differ from the ones the engine was compiled from.
   *
   * What a download cannot say: a list the user removed, or a blocker they switched off, changes the
   * rules without anything having been fetched.
   */
  #selectionChanged(): boolean {
    const compiled = this.#compiledFor
    if (compiled === null) return true
    const urls = this.#configuredLists()
    return urls.length !== compiled.length || urls.some((url, index) => url !== compiled[index])
  }

  /**
   * Resolves once no refresh is running.
   *
   * Exists for two callers with the same need. A test has to be able to wait for work `start()`
   * deliberately does not await; and a shutdown has to let a half-written cache finish, because
   * interrupting `writeAtomically` between its write and its rename leaves a `.tmp` file and no
   * manifest — which the next launch reads as "nothing cached" and re-downloads every list.
   */
  async whenIdle(): Promise<void> {
    // Awaited twice: the first await lets a refresh that was queued *by* the one we just waited for
    // settle as well, which is the state `start()` produces.
    await this.#inFlight
    await this.#inFlight
  }

  /**
   * Reacts to a settings change.
   *
   * Only two keys matter, and checking them rather than recompiling on every change is not
   * micro-optimisation: compiling a hundred thousand rules takes long enough to be felt, and this
   * runs on the main process's own thread while the user is moving a slider.
   */
  onSettingsChanged(changed: Readonly<Record<string, unknown>>): void {
    if (!('privacy.blockerLists' in changed) && !('privacy.blockerEnabled' in changed)) return
    // A list added by the user has no cached copy yet, so this has to be the fetching path rather
    // than the reading one — otherwise the new list would apply only after a restart.
    void this.refresh()
  }

  /** Recompiles the user's own rules alone. See `FilterEngine` for why they are separate. */
  reloadUserRules(): void {
    this.#engine.replaceUserRules(this.#userRules())
  }

  status(): FilterStatus {
    return {
      configured: this.#configuredLists().length,
      loaded: this.#loadedUrls.length,
      networkRules: this.#engine.networkRuleCount,
      cosmeticRules: this.#engine.cosmeticRuleCount,
      scriptletRules: this.#engine.scriptletRuleCount,
      userRules: this.#engine.userRuleCount,
      // Copied rather than handed out: the counters are a snapshot, and a caller holding the array
      // this class keeps could reorder the outcomes the settings page is about to render.
      diagnostics: { ...this.#engine.diagnostics },
      lastRefresh: this.#lastRefresh === null ? null : [...this.#lastRefresh]
    }
  }

  /**
   * The lists to use, or none at all when the blocker is switched off.
   *
   * Returning an empty list rather than skipping the compile is what makes "off" mean off: the engine
   * ends up with no rules, so nothing is matched and nothing is hidden. Leaving the rules compiled and
   * relying on a check elsewhere would be one forgotten check away from a blocker that still blocks
   * after the user turned it off.
   */
  #configuredLists(): readonly string[] {
    const settings = this.#getSettings()
    if (!settings['privacy.blockerEnabled']) return []
    return settings['privacy.blockerLists']
  }

  async #compileFromCache(): Promise<void> {
    try {
      const urls = this.#configuredLists()
      const cached = await this.#store.load(urls)
      this.#engine.replaceLists(cached.map((list) => list.text))
      this.#loadedUrls = cached.map((list) => list.url)
      // After the compile, so a first attempt that threw is not mistaken for one that succeeded.
      this.#compiledFor = [...urls]
      // The user's rules are compiled separately and are not touched by a list reload, but the engine
      // was rebuilt from scratch here, so they have to be put back.
      this.#engine.replaceUserRules(this.#userRules())
    } finally {
      /*
        The held navigations go on their way on the first *attempt*, not the first success.

        A cache that cannot be read is a browser without a blocker for one launch; a hold that is never
        released would be a browser that adds three quarters of a second to every page it ever opens.
        `replaceLists` is a plain assignment, so nothing can observe half an index either way.
      */
      this.#releaseHold?.()
      this.#releaseHold = null
    }
  }
}
