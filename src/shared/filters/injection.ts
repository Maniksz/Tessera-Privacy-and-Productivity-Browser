import type { DocumentFeatures } from './features.js'
import type { ScriptletCall } from './scriptlets.js'
import type { ProceduralSelector } from './procedural.js'

/**
 * How cosmetic rules get from the core into a page.
 *
 * Zod-free and dependency-free, because the preload imports it: a value import of the validation
 * library there would land in a bundle that runs in every renderer, and the preload's size budget is
 * already the tightest in the project.
 *
 * ## Two channels, because there are two moments
 *
 * A page's *host-specific* rules — `example.com##.ad-slot` — are known from the address alone, so they
 * can be answered before any script runs. That has to be synchronous: `document-start` is the last
 * moment before the page's own code, and an awaited answer arrives after it, which means a visible
 * flash of the element the rule was meant to hide.
 *
 * The *generic* rules — `##.sponsored`, which apply everywhere — are a different problem. There are
 * tens of thousands of them, and sending all of them to every page would be megabytes of CSS per
 * document. So the page reports which classes, ids and tags it actually contains, and gets back only
 * the selectors that could match. That needs the DOM, so it happens after it exists, and it may happen
 * again when a single-page application builds more of itself — which makes it asynchronous, repeated,
 * and incremental.
 *
 * ## Why the specific channel is a replacement, and why that now matters more
 *
 * The page *replaces* its host-specific stylesheet whenever this channel speaks, rather than
 * appending to it. That was already what made a rule written now apply to the page in front of the
 * person who wrote it — and what made deleting one un-hide, which is the half that makes an
 * over-eager rule recoverable.
 *
 * It is also the whole of what the view-bound delivery needed. The text on this channel is no longer
 * a function of the address alone: two views on the same site can be sent different stylesheets,
 * because one of them may be showing an element picker's provisional rule or the session rules of a
 * private window (KTD3, R20). Nothing about the channel changed for that, and nothing needs to —
 * but an appending receiver would turn every re-serve into an accumulation, so the replacement is
 * now load-bearing rather than merely convenient. The generic channel is the opposite by design and
 * stays that way: it is incremental, and what it sends is a function of the document's features.
 *
 * ## Why these are not bridge channels
 *
 * Neither goes through `shared/ipc/channels.ts`. A visited page has no bridge at all (spec 6) and
 * cannot reach `ipcRenderer`; these are spoken by the preload only. Routing them through the contract
 * would add two channels that every page uses to the surface `sender-policy.ts` has to defend, for no
 * gain — the same reasoning as `FINGERPRINT_PLAN_CHANNEL`.
 */

/** Synchronous, at `document-start`: the rules that follow from the address alone. */
export const COSMETIC_SPECIFIC_CHANNEL = 'tessera:cosmetic-specific'

/** Asynchronous, after the DOM exists and again as it grows: the generic rules that could match it. */
export const COSMETIC_GENERIC_CHANNEL = 'tessera:cosmetic-generic'

/**
 * From the core: report everything again, from the start.
 *
 * A page mentions each name once (`FeatureSurvey`). A report that arrives while the blocker is off, or
 * before the lists are compiled, gets no answer, so the core asks for it again once it has one.
 */
export const RESURVEY_CHANNEL = 'tessera:cosmetic-resurvey'

/**
 * Synchronous, at `document-start`: the scriptlets to run in this document.
 *
 * Synchronous for a stronger reason than the specific stylesheet has. A late stylesheet shows an advert
 * for a moment; a late scriptlet is useless — `abort-current-script` has to have redefined the property
 * *before* the inline script that reads it runs, and there is no second chance. `document-start` is the
 * last moment before the page's own scripts, so the answer has to arrive without an await.
 */
export const SCRIPTLET_CHANNEL = 'tessera:scriptlets'

/**
 * Asynchronous, once the DOM exists: the selectors no CSS engine can evaluate.
 *
 * Asynchronous, unlike the other two, and that is not a compromise — it is what the feature *is*. A
 * procedural selector matches on the document's text, computed styles and ancestry, none of which exists at
 * `document-start`. So there is nothing to gain by blocking for the answer and a page-load to lose.
 */
export const PROCEDURAL_CHANNEL = 'tessera:procedural'

/**
 * How many distinct feature names one report may carry, per kind.
 *
 * A bound rather than trust. The report crosses a process boundary on every mutation burst, and a
 * page can hold a hundred thousand elements — an unbounded survey would be a message larger than the
 * document that produced it. Two thousand names is far past any real page's vocabulary: the largest
 * sites use a few hundred distinct classes, and a page that somehow exceeds this loses only the
 * *generic* rules for its rarest names, never the host-specific ones.
 */
export const MAX_REPORTED_FEATURES = 2_000

/**
 * How many names per kind a page remembers having reported, before it starts over.
 *
 * A chat that gives every message its own id would otherwise grow the memory for as long as the tab is
 * open. Starting over costs a few repeated names, which the core answers with nothing
 * (`GenericFeatureCursor`); refusing new names at the limit would stop hiding adverts instead.
 */
export const MAX_REMEMBERED_FEATURES = 20_000

/**
 * A minimal element, so the survey can be tested without a DOM.
 *
 * `unknown` because the DOM types are wrong about forms: `form.id` is the *field* named "id" when the
 * form has one, and the same goes for the other two. An element in a report cannot cross the process
 * boundary, and the send that throws takes every other name in the report with it.
 */
export interface SurveyedElement {
  readonly tagName: unknown
  readonly id: unknown
  readonly classList: unknown
}

/**
 * What one document has told the core about itself, and so what it has not told yet.
 *
 * The page hands over the elements that were added or renamed, not the whole document, so this is where
 * "seen before" lives. The core keeps the same account on its side and never serves a selector twice;
 * keeping it here as well is what turns a message per mutation burst into one per genuinely new name.
 *
 * Tags are lower-cased, because a selector is. Empty names are dropped: `class=""` and a missing id both
 * yield one, and a key of `""` could match an empty entry in the index — a whole-page hide from a missing
 * attribute. The order is the order first seen, which matters only for what the cap on one report cuts.
 */
export class FeatureSurvey {
  readonly #classes = new Set<string>()
  readonly #ids = new Set<string>()
  readonly #tags = new Set<string>()

  /** The names in these elements that have not been reported, or `null` when there are none. */
  take(elements: Iterable<SurveyedElement>): DocumentFeatures | null {
    const classes: string[] = []
    const ids: string[] = []
    const tags: string[] = []
    for (const seen of [this.#classes, this.#ids, this.#tags]) {
      if (seen.size >= MAX_REMEMBERED_FEATURES) seen.clear()
    }

    for (const element of elements) {
      const { tagName, id, classList } = element
      if (typeof tagName === 'string') note(tagName.toLowerCase(), this.#tags, tags)
      note(id, this.#ids, ids)
      if (isIterable(classList)) for (const name of classList) note(name, this.#classes, classes)
    }

    return classes.length + ids.length + tags.length === 0 ? null : { classes, ids, tags }
  }
}

/** A name past the cap is not marked as seen, so it is reported when it turns up again. */
function note(name: unknown, seen: Set<string>, report: string[]): void {
  if (typeof name !== 'string' || name === '' || seen.has(name)) return
  if (report.length >= MAX_REPORTED_FEATURES) return
  seen.add(name)
  report.push(name)
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.iterator in value
}

/** What the core sends back. `null` means "nothing to add", which is the common answer. */
export type CosmeticStyles = string | null

/** Total, because the answer crosses a process boundary and an old build may answer anything. */
export function asCosmeticStyles(value: unknown): CosmeticStyles {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * Total, for the scriptlet answer.
 *
 * The preload receives this over IPC from a build that may be older or newer than it, and hands each call
 * straight to a function that runs in the page's world. So the shape is re-established here rather than
 * trusted: a name that is not a string, or arguments that are not strings, would reach `runScriptlets` as
 * whatever they are and be interpolated into a regular expression or a property path.
 *
 * A malformed entry is dropped rather than repaired. There is no sensible repair for "the core sent a
 * scriptlet call this build cannot read", and running an approximation of one is worse than running none.
 */
export function asScriptletCalls(value: unknown): ScriptletCall[] {
  if (!Array.isArray(value)) return []
  const calls: ScriptletCall[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const candidate = entry as Record<string, unknown>
    const { name, args } = candidate
    if (typeof name !== 'string' || name === '') continue
    if (!Array.isArray(args)) continue
    if (!args.every((argument): argument is string => typeof argument === 'string')) continue
    calls.push({ name, args })
  }
  return calls
}

/**
 * Total, for the procedural answer.
 *
 * Re-established rather than trusted, for the reason `asScriptletCalls` gives: this crosses IPC from a build
 * that may differ from the preload's, and each entry drives a `querySelectorAll` and a style write. A
 * malformed step is dropped rather than repaired — there is no sensible repair for "the core sent a chain
 * this build cannot read", and evaluating an approximation of one would hide the wrong element.
 *
 * Structural and shallow on purpose: the shapes are checked, the *meanings* are not. A `has-text` pattern
 * that is nonsense matches nothing, which is a rule that does nothing — the safe direction.
 */
export function asProceduralSelectors(value: unknown): ProceduralSelector[] {
  if (!Array.isArray(value)) return []
  const selectors: ProceduralSelector[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const candidate = entry as Record<string, unknown>
    if (typeof candidate['css'] !== 'string' || candidate['css'] === '') continue
    if (!Array.isArray(candidate['steps'])) continue
    const action = candidate['action']
    if (typeof action !== 'object' || action === null) continue
    if (typeof (action as Record<string, unknown>)['kind'] !== 'string') continue
    selectors.push(entry as ProceduralSelector)
  }
  return selectors
}

/** Total in the other direction: what the core receives may be anything at all. */
export function asDocumentFeatures(value: unknown): DocumentFeatures {
  if (typeof value !== 'object' || value === null) return { classes: [], ids: [], tags: [] }
  const candidate = value as Record<string, unknown>
  return {
    classes: asNameList(candidate['classes']),
    ids: asNameList(candidate['ids']),
    tags: asNameList(candidate['tags'])
  }
}

function asNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    .slice(0, MAX_REPORTED_FEATURES)
}

/**
 * Which document a filtering request is about, or `null` for one that has nothing to filter.
 *
 * Extracted from the injector so it can be tested, because it holds the one decision in that file that can
 * be wrong in a way nobody would notice: the address the *preload* reports is preferred over the view's
 * own, and the reason is a race rather than trust. At `document-start` the view's URL has already moved to
 * the page being loaded while the preload runs for it, and by the time an asynchronous report arrives the
 * view may have moved again. The preload knows which document it is; the view only knows where it is
 * heading.
 *
 * It is still checked for being a real web address, because a compromised renderer can report anything —
 * and the worst that achieves is being served another site's *hiding* rules, which hides things rather
 * than revealing them.
 *
 * `null` for `about:blank`, `data:` documents and our own internal pages: none has a host to key rules on,
 * and a downloaded list rearranging the browser's own settings screen is not a thing anybody wants.
 */
export function injectableDocumentUrl(reported: unknown, fallback: string): string | null {
  const candidate = typeof reported === 'string' && reported !== '' ? reported : fallback
  try {
    const { protocol } = new URL(candidate)
    return protocol === 'http:' || protocol === 'https:' ? candidate : null
  } catch {
    return null
  }
}
