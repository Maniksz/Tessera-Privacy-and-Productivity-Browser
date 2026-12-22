import { describe, expect, it } from 'vitest'
import type { DocumentFeatures } from '@shared/filters/features.js'
import {
  FeatureSurvey,
  MAX_REMEMBERED_FEATURES,
  MAX_REPORTED_FEATURES,
  asCosmeticStyles,
  asDocumentFeatures,
  injectableDocumentUrl,
  type SurveyedElement
} from '@shared/filters/injection.js'

/**
 * How a page tells the core what it contains, so it can be sent only the hiding rules that could match.
 *
 * The whole point is proportion. There are tens of thousands of generic cosmetic selectors — around
 * fifty thousand in the four lists this browser ships with — and sending all of them to every document
 * would be megabytes of CSS per page. So the page reports its vocabulary, and that report crosses a
 * process boundary on every mutation burst, which makes its size and its repetition the two things worth
 * testing.
 *
 * The matching itself is `filter-features.test.ts` and `filter-cosmetic.test.ts`; the engine-side seam is
 * `filter-injection.test.ts`. This is only the transport.
 */

function element(overrides: Partial<SurveyedElement> = {}): SurveyedElement {
  return { tagName: 'DIV', id: '', classList: [], ...overrides }
}

/** One report from a survey that has seen nothing yet. */
function firstReport(elements: readonly SurveyedElement[]): DocumentFeatures | null {
  return new FeatureSurvey().take(elements)
}

describe('surveying elements', () => {
  it('lower-cases tag names, because a selector is written in lower case', () => {
    expect(firstReport([element({ tagName: 'DIV' })])?.tags).toEqual(['div'])
  })

  it('keeps class and id case, because those are case-sensitive in the page', () => {
    const features = firstReport([element({ id: 'Masthead', classList: ['AdSlot'] })])
    expect(features?.ids).toEqual(['Masthead'])
    expect(features?.classes).toEqual(['AdSlot'])
  })

  it('reports each name once, however many elements carry it', () => {
    const features = firstReport([
      element({ classList: ['card', 'ad'] }),
      element({ classList: ['card'] })
    ])
    expect(features).toEqual({ classes: ['card', 'ad'], ids: [], tags: ['div'] })
  })

  it('drops empty names, which would key a rule for the whole page', () => {
    expect(firstReport([element({ id: '', classList: ['', 'real'], tagName: '' })])).toEqual({
      classes: ['real'],
      ids: [],
      tags: []
    })
  })

  it('ignores an id that is not text, which a form with a field named "id" has', () => {
    // `form.id` is then the field itself. In the report it could not cross the process boundary, and
    // the whole report was lost with it.
    const form = element({ tagName: 'FORM', id: { tagName: 'INPUT' }, classList: ['login'] })
    expect(firstReport([form])).toEqual({ classes: ['login'], ids: [], tags: ['form'] })
  })

  it('passes over an element whose fields hide its own properties, and keeps the rest', () => {
    // The same trick with a field named "tagName" or "classList".
    const field = { tagName: 'INPUT' }
    const form = { tagName: field, id: 'login', classList: field } as unknown as SurveyedElement
    expect(firstReport([form, element({ classList: ['ad'] })])).toEqual({
      classes: ['ad'],
      ids: ['login'],
      tags: ['div']
    })
  })

  it('has nothing to report for nothing', () => {
    expect(firstReport([])).toBeNull()
  })
})

describe('reporting only what is new', () => {
  it('stays silent when a chat appends another message of the same kind', () => {
    const survey = new FeatureSurvey()
    const message = element({ classList: ['chat-line'] })
    survey.take([message])
    expect(survey.take([message])).toBeNull()
  })

  it('leaves out everything it has reported before', () => {
    const survey = new FeatureSurvey()
    survey.take([element({ classList: ['a'], id: 'one' })])
    expect(survey.take([element({ classList: ['a', 'b'], id: 'one' })])).toEqual({
      classes: ['b'],
      ids: [],
      tags: []
    })
  })

  it('tells the three kinds apart, so a class does not hide an id of the same name', () => {
    const survey = new FeatureSurvey()
    survey.take([element({ classList: ['banner'] })])
    expect(survey.take([element({ id: 'banner' })])?.ids).toEqual(['banner'])
  })

  it('caps one report and hands over the rest the next time it is seen', () => {
    const survey = new FeatureSurvey()
    const many = Array.from({ length: MAX_REPORTED_FEATURES + 50 }, (_value, index) =>
      element({ id: `id-${index}`, classList: [`class-${index}`] })
    )
    const first = survey.take(many)
    expect(first?.ids).toHaveLength(MAX_REPORTED_FEATURES)
    expect(first?.classes).toHaveLength(MAX_REPORTED_FEATURES)
    // Document order is kept, so what is cut is the end of the page.
    expect(first?.classes[0]).toBe('class-0')
    expect(survey.take(many)?.ids).toHaveLength(50)
  })

  it('still notices a new name after a page has made up ids for hours', () => {
    // A chat that numbers its messages. The memory has to stay bounded without going deaf.
    const survey = new FeatureSurvey()
    const reports = Math.ceil(MAX_REMEMBERED_FEATURES / MAX_REPORTED_FEATURES) + 1
    for (let report = 0; report < reports; report += 1) {
      survey.take(
        Array.from({ length: MAX_REPORTED_FEATURES }, (_value, index) =>
          element({ id: `message-${report}-${index}` })
        )
      )
    }
    expect(survey.take([element({ id: 'ad-banner' })])?.ids).toEqual(['ad-banner'])
    // Forgotten, so reported once more: the core answers a repeat with nothing.
    expect(survey.take([element({ id: 'message-0-0' })])?.ids).toEqual(['message-0-0'])
  })
})

describe('what crosses the boundary', () => {
  it('reads a stylesheet, and treats an empty one as nothing', () => {
    // `''` and `null` mean the same thing to the caller — "add no rules" — so collapsing them here saves
    // every call site a second check it could forget.
    expect(asCosmeticStyles('.ad { display: none }')).toBe('.ad { display: none }')
    expect(asCosmeticStyles('')).toBeNull()
    expect(asCosmeticStyles(null)).toBeNull()
  })

  it('refuses anything that is not a stylesheet', () => {
    // The answer comes from our own core, so this is a totality boundary rather than a trust one: an old
    // build, or no responder at all, must lead to "hide nothing" instead of a throw inside a preload —
    // which would take the whole page with it.
    for (const value of [undefined, 42, {}, [], true]) {
      expect(asCosmeticStyles(value), JSON.stringify(value)).toBeNull()
    }
  })

  it('reads a survey, however it arrives', () => {
    expect(asDocumentFeatures({ classes: ['a'], ids: ['b'], tags: ['div'] })).toEqual({
      classes: ['a'],
      ids: ['b'],
      tags: ['div']
    })
  })

  it('answers with empty lists for anything unrecognisable', () => {
    /*
      This one *is* a trust boundary: the survey comes from a renderer, and a compromised renderer can
      send anything. Empty lists mean "no generic rules apply", which is the safe direction — the page
      loses hiding, it does not gain anything.
    */
    for (const value of [undefined, null, 'features', 42, []]) {
      expect(asDocumentFeatures(value), String(value)).toEqual({ classes: [], ids: [], tags: [] })
    }
  })

  it('drops non-string and empty entries from a reported list', () => {
    expect(asDocumentFeatures({ classes: ['a', 42, '', null, 'b'] }).classes).toEqual(['a', 'b'])
  })

  it('caps a reported list, so a renderer cannot make the core do unbounded work', () => {
    const oversized = Array.from({ length: MAX_REPORTED_FEATURES + 100 }, (_v, i) => `c-${i}`)
    expect(asDocumentFeatures({ classes: oversized }).classes).toHaveLength(MAX_REPORTED_FEATURES)
  })

  it('tolerates a partial survey', () => {
    // A build that reported only classes, or a message truncated in transit. Each kind stands alone.
    expect(asDocumentFeatures({ classes: ['a'] })).toEqual({ classes: ['a'], ids: [], tags: [] })
  })
})

describe('which document a request is about', () => {
  it('prefers what the preload reported over the view own address', () => {
    /*
      A race, not a trust decision. At `document-start` the view URL has already moved to the page being
      loaded while the preload runs for it; by the time an asynchronous report arrives the view may have
      moved again. The preload knows which document it *is*.
    */
    expect(injectableDocumentUrl('https://real.example/page', 'https://stale.example/')).toBe(
      'https://real.example/page'
    )
  })

  it('falls back to the view address when nothing was reported', () => {
    for (const reported of [undefined, null, '', 42, {}]) {
      expect(
        injectableDocumentUrl(reported, 'https://fallback.example/'),
        JSON.stringify(reported)
      ).toBe('https://fallback.example/')
    }
  })

  it('refuses anything that is not a web page', () => {
    /*
      `about:blank` and a `data:` document have no host to key rules on, and an internal page must never be
      restyled by a downloaded list — that would be a filter list rearranging the browser own settings
      screen. Refusing here rather than at each call site means there is one place to get it right.
    */
    for (const url of [
      'about:blank',
      'data:text/html,<p>x',
      'tessera://settings',
      'file:///tmp/page.html',
      'not a url',
      ''
    ]) {
      expect(injectableDocumentUrl(url, 'about:blank'), url).toBeNull()
    }
  })

  it('accepts plain http as well as https', () => {
    // A local development server is an ordinary page and gets the same treatment.
    expect(injectableDocumentUrl('http://127.0.0.1:3000/app', '')).toBe('http://127.0.0.1:3000/app')
  })
})
