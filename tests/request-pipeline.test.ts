import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  NO_GATE,
  STAGE_ORDER,
  evaluateStages,
  holdMainFrameRequests,
  installKillSwitchOnly,
  installRequestPipeline,
  type FilterListEngine,
  type HttpsOnlyWiring,
  type KillSwitchGate,
  type PipelineHooks,
  type RequestContext
} from '@main/privacy/RequestPipeline.js'
import type { KillSwitchVerdict } from '@shared/network/proxy-rules.js'
import { FilterEngine } from '@main/privacy/FilterEngine.js'
import {
  HttpsExemptions,
  httpsExemptionsFor,
  type ContinueGrant
} from '@main/privacy/https-exemptions.js'
import {
  ContinueTokens,
  interstitialTargetOf,
  interstitialTokenOf
} from '@shared/privacy/https-token.js'
import type { Locale } from '@shared/i18n/catalog.js'
import { defaultSettings, type SettingsSnapshot } from '@shared/settings/definitions.js'

/**
 * Spec 4 requires the filter stages to run as one ordered pipeline through a
 * single interception point, and warns that independent registration leaves part
 * of the protection silently ineffective. These tests pin the order and check
 * each stage in isolation.
 */

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    url: 'https://example.com/',
    resourceType: 'mainFrame',
    documentUrl: 'https://example.com/',
    // The page asks for itself unless a test puts it in a frame.
    topUrl: overrides.documentUrl === undefined ? 'https://example.com/' : overrides.documentUrl,
    method: 'GET',
    settings: defaultSettings(),
    webContentsId: null,
    ...overrides
  }
}

function withSettings(patch: Partial<SettingsSnapshot>): SettingsSnapshot {
  return { ...defaultSettings(), ...patch }
}

describe('pipeline ordering', () => {
  it('keeps the order spec 4 prescribes', () => {
    expect([...STAGE_ORDER]).toEqual([
      // First, before anything that could redirect a request somewhere the kill switch never judged.
      'kill-switch',
      'telemetry',
      'blocker',
      'redirect',
      'tracking-params',
      'https-upgrade'
    ])
  })
})

describe('telemetry stage', () => {
  it('blocks a substrate telemetry endpoint', () => {
    const outcome = evaluateStages(
      context({ url: 'https://optimizationguide-pa.googleapis.com/v1', resourceType: 'xhr' })
    )
    expect(outcome).toEqual({ action: 'block', reason: 'telemetry' })
  })

  it('blocks subdomains of a telemetry host', () => {
    const outcome = evaluateStages(context({ url: 'https://a.b.safebrowsing.googleapis.com/x' }))
    expect(outcome.action).toBe('block')
  })

  it('does not block an unrelated Google service', () => {
    const outcome = evaluateStages(
      context({ url: 'https://fonts.googleapis.com/css', resourceType: 'stylesheet' })
    )
    expect(outcome.action).toBe('continue')
  })

  it('lets a page navigate to Google sign-in', () => {
    // YouTube's "Sign in" is a top-level navigation here; blocking the host broke every Google login.
    const outcome = evaluateStages(
      context({
        url: 'https://accounts.google.com/ServiceLogin?service=youtube',
        resourceType: 'mainFrame'
      })
    )
    expect(outcome.action).toBe('continue')
  })

  it("lets a page's embedded Google translator work", () => {
    // The website translator widget loads from one host and translates through the other.
    for (const url of [
      'https://translate.googleapis.com/_/translate_http/_/js/k=translate_http.tr.en_GB',
      'https://translate-pa.googleapis.com/v1/translateHtml'
    ]) {
      expect(evaluateStages(context({ url, resourceType: 'xhr' })).action, url).toBe('continue')
    }
  })

  it('respects the setting', () => {
    const outcome = evaluateStages(
      context({
        url: 'https://safebrowsing.googleapis.com/x',
        resourceType: 'xhr',
        settings: withSettings({
          'privacy.blockTelemetryDomains': false,
          'privacy.stripTrackingParameters': false
        })
      })
    )
    expect(outcome.action).toBe('continue')
  })

  it('lets a request through whose address names no host', () => {
    // Nothing to compare against the list. `file:` has an empty host and a malformed address has none at
    // all; neither is a telemetry endpoint, and treating "unknown" as "blocked" would break local pages.
    for (const url of ['file:///Users/me/page.html', 'not a url']) {
      expect(evaluateStages(context({ url, resourceType: 'xhr' })).action, url).toBe('continue')
    }
  })
})

describe('blocker stage', () => {
  const engine: FilterListEngine = {
    matches: (ctx) => ctx.url.includes('/ads/'),
    cosmeticStylesFor: () => null
  }

  it('blocks what the filter engine matches', () => {
    const outcome = evaluateStages(
      context({ url: 'https://cdn.example.com/ads/banner.js', resourceType: 'script' }),
      engine
    )
    expect(outcome).toEqual({ action: 'block', reason: 'blocker' })
  })

  it('is skipped entirely when no engine is wired up', () => {
    // Better a skipped stage than an approximation that understands a fraction
    // of the filter syntax (spec 4).
    const outcome = evaluateStages(
      context({ url: 'https://cdn.example.com/ads/banner.js', resourceType: 'script' }),
      null
    )
    expect(outcome.action).toBe('continue')
  })

  it('respects the setting', () => {
    const outcome = evaluateStages(
      context({
        url: 'https://cdn.example.com/ads/banner.js',
        resourceType: 'script',
        settings: withSettings({ 'privacy.blockerEnabled': false })
      }),
      engine
    )
    expect(outcome.action).toBe('continue')
  })

  describe('a site the user switched filtering off for', () => {
    /**
     * The per-site off switch, at the point where it has to take effect.
     *
     * The interesting part is *which* URL decides. A third-party advert host is not in the user's list
     * and never will be — they exempted the site they were reading, not the advert network it pulls
     * from. So the decision has to be keyed on `topUrl`, and a stage that read `url` instead would
     * exempt nothing that matters while looking entirely correct in a test written with a first-party
     * request.
     */
    const exempt = withSettings({ 'privacy.blockerOffForSites': ['example.com'] })

    it("lets the page's own requests through", () => {
      const outcome = evaluateStages(
        context({
          url: 'https://example.com/ads/banner.js',
          resourceType: 'script',
          documentUrl: 'https://example.com/',
          settings: exempt
        }),
        engine
      )
      expect(outcome.action).toBe('continue')
    })

    it('lets a third-party request from that page through too', () => {
      // The case the feature exists for, and the one a naive implementation gets wrong: the advert host
      // is not the exempt host.
      const outcome = evaluateStages(
        context({
          url: 'https://cdn.adnetwork.test/ads/banner.js',
          resourceType: 'script',
          documentUrl: 'https://www.example.com/article',
          settings: exempt
        }),
        engine
      )
      expect(outcome.action).toBe('continue')
    })

    it('still blocks the same request from a site that is not exempt', () => {
      const outcome = evaluateStages(
        context({
          url: 'https://cdn.adnetwork.test/ads/banner.js',
          resourceType: 'script',
          documentUrl: 'https://other.test/article',
          settings: exempt
        }),
        engine
      )
      expect(outcome).toEqual({ action: 'block', reason: 'blocker' })
    })

    it('still blocks a request whose document is unknown', () => {
      /*
        Filtering is the default, and a request that cannot be attributed to a document is not evidence
        that the user asked for less of it. Failing the other way would turn every unattributable request
        into an exemption.
      */
      const outcome = evaluateStages(
        context({
          url: 'https://cdn.adnetwork.test/ads/banner.js',
          resourceType: 'script',
          documentUrl: null,
          settings: exempt
        }),
        engine
      )
      expect(outcome.action).toBe('block')
    })

    it('leaves the other stages running', () => {
      /*
        The promise `site-exemption.ts` makes and the reason it is narrow: an exempt site is one this
        browser does not *filter*, not one it stops protecting. Somebody switches this on because a page
        is broken, and the measures they would otherwise lose — HTTPS-only here, and with it cookie
        blocking, referrer trimming and fingerprint masking — have nothing to do with a broken page.
      */
      const outcome = evaluateStages(
        context({
          url: 'http://example.com/article',
          resourceType: 'mainFrame',
          documentUrl: 'http://example.com/article',
          settings: exempt
        }),
        engine
      )
      expect(outcome.action, 'HTTPS-only stopped applying to an exempt site').not.toBe('continue')
    })

    it('blocks a telemetry host on an exempt site', () => {
      // Same promise, the other stage that is easy to lose by widening the exemption "for consistency".
      const outcome = evaluateStages(
        context({
          url: 'https://safebrowsing.googleapis.com/x',
          resourceType: 'xhr',
          documentUrl: 'https://example.com/',
          settings: exempt
        }),
        engine
      )
      expect(outcome).toEqual({ action: 'block', reason: 'telemetry' })
    })
  })
})

/**
 * The document an exemption is looked up under, as the installed listener reads it from Electron's
 * `details`. The stage tests above hand the answer in; these prove the listener finds it.
 */
describe('the site exemption on an installed session', () => {
  type Listener = (details: unknown, callback: (r: unknown) => void) => void

  const advert = 'https://cdn.adnetwork.test/ads/banner.js'

  function install(hooks: Partial<PipelineHooks> = {}, engine = blockEverything): Listener {
    const registered: Listener[] = []
    const session = {
      webRequest: {
        onBeforeRequest(listener: Listener | null) {
          if (listener !== null) registered.push(listener)
        }
      }
    }
    installRequestPipeline({
      session: session as never,
      getSettings: () => withSettings({ 'privacy.blockerOffForSites': ['example.com'] }),
      filterEngine: engine,
      hooks
    })
    return registered[0]!
  }

  const blockEverything: FilterListEngine = { matches: () => true, cosmeticStylesFor: () => null }

  function answer(listener: Listener, details: Record<string, unknown>): unknown {
    const callback = vi.fn()
    listener({ url: advert, method: 'GET', resourceType: 'script', ...details }, callback)
    expect(callback).toHaveBeenCalledTimes(1)
    return callback.mock.calls[0]![0]
  }

  it('covers a request made by a foreign iframe on the exempt page', () => {
    const frame = {
      url: 'https://embed.adnetwork.test/slot',
      top: { url: 'https://example.com/article' }
    }
    expect(answer(install(), { frame })).toEqual({})
  })

  it('does not follow the exempt site into an iframe on somebody else’s page', () => {
    const frame = { url: 'https://example.com/widget', top: { url: 'https://other.test/' } }
    expect(answer(install(), { frame })).toEqual({ cancel: true })
  })

  it('still hands the filter lists the frame, which is what `$domain=` is about', () => {
    const matches = vi.fn(() => false)
    const onRequest = vi.fn()
    const listener = install({ onRequest }, { matches, cosmeticStylesFor: () => null })
    const frame = { url: 'https://embed.test/slot', top: { url: 'https://other.test/' } }
    answer(listener, { frame })
    expect(matches).toHaveBeenCalledWith(
      expect.objectContaining({ documentUrl: 'https://embed.test/slot' })
    )
    expect(onRequest).toHaveBeenCalledWith(
      expect.objectContaining({ documentUrl: 'https://embed.test/slot' })
    )
  })

  it('answers a request whose frame is already gone, and filters it', () => {
    // A disposed `WebFrameMain` throws on every property. Uncaught here, the request never gets an answer.
    const frame = {
      get url(): string {
        throw new Error('Render frame was disposed before WebFrameMain could be accessed')
      },
      get top(): never {
        throw new Error('Render frame was disposed before WebFrameMain could be accessed')
      }
    }
    expect(answer(install(), { frame })).toEqual({ cancel: true })
  })
})

describe('blocker stage with the real filter engine', () => {
  /**
   * The engine reaching the pipeline through the one interception point.
   *
   * The stage tests above use a stub, which proves the wiring but not that the
   * engine and the stage agree about anything. These use real EasyList lines and
   * the real `FilterEngine`, so a change to either side that breaks the other
   * shows up here rather than in a browser.
   */
  const engine = new FilterEngine({
    lists: [
      [
        '||ad.doubleclick.net^',
        '||0emm.com^$third-party',
        '/2x2.gif?$image',
        '@@||ad.linksynergy.com^$image',
        '||ad.linksynergy.com^'
      ].join('\n')
    ],
    getSettings: defaultSettings
  })

  it('blocks a host the lists name', () => {
    const outcome = evaluateStages(
      context({ url: 'https://ad.doubleclick.net/ddm/ad', resourceType: 'image' }),
      engine
    )
    expect(outcome).toEqual({ action: 'block', reason: 'blocker' })
  })

  it('honours a list exception rather than blocking anyway', () => {
    const outcome = evaluateStages(
      context({ url: 'https://ad.linksynergy.com/pixel.gif', resourceType: 'image' }),
      engine
    )
    expect(outcome.action).toBe('continue')
  })

  it('takes the resource type from Electron’s own name for it', () => {
    const url = 'https://cdn.example.org/2x2.gif?id=1'
    expect(evaluateStages(context({ url, resourceType: 'image' }), engine).action).toBe('block')
    expect(evaluateStages(context({ url, resourceType: 'script' }), engine).action).toBe('continue')
  })

  it('takes the party from the document the request belongs to', () => {
    const url = 'https://t.0emm.com/pixel.gif'
    expect(
      evaluateStages(
        context({ url, resourceType: 'image', documentUrl: 'https://news.example.org/' }),
        engine
      ).action
    ).toBe('block')
    expect(
      evaluateStages(
        context({ url, resourceType: 'image', documentUrl: 'https://www.0emm.com/' }),
        engine
      ).action
    ).toBe('continue')
  })

  it('leaves an ordinary page request alone', () => {
    const outcome = evaluateStages(
      context({ url: 'https://en.wikipedia.org/wiki/Berlin', documentUrl: null }),
      engine
    )
    expect(outcome.action).toBe('continue')
  })

  it('still lets the telemetry stage decide first', () => {
    // Stage order is data, and the blocker sits behind the telemetry list.
    const outcome = evaluateStages(
      context({ url: 'https://safebrowsing.googleapis.com/v4', resourceType: 'xhr' }),
      engine
    )
    expect(outcome).toEqual({ action: 'block', reason: 'telemetry' })
  })
})

describe('redirect stage', () => {
  it('follows the real destination out of a redirector', () => {
    const outcome = evaluateStages(
      context({
        url: 'https://go.redirectingat.com/?url=https%3A%2F%2Fshop.example.com%2Fitem',
        documentUrl: 'https://news.example.org/article'
      })
    )
    expect(outcome).toEqual({
      action: 'redirect',
      url: 'https://shop.example.com/item',
      reason: 'redirect'
    })
  })

  it('blocks a redirector with no recoverable destination', () => {
    const outcome = evaluateStages(
      context({
        url: 'https://anrdoezrs.net/click-1234-5678',
        documentUrl: 'https://news.example.org/article'
      })
    )
    expect(outcome).toEqual({ action: 'block', reason: 'redirect' })
  })

  it('leaves same-site navigation alone', () => {
    const outcome = evaluateStages(
      context({
        url: 'https://sub.doubleclick.net/page',
        documentUrl: 'https://other.doubleclick.net/from'
      })
    )
    expect(outcome.action).toBe('continue')
  })

  it('ignores subresources, which belong to the blocker stage', () => {
    const outcome = evaluateStages(
      context({
        url: 'https://anrdoezrs.net/pixel.gif',
        resourceType: 'image',
        documentUrl: 'https://news.example.org/article'
      })
    )
    expect(outcome.action).toBe('continue')
  })

  it('does not block a parcel-tracking host', () => {
    // The regression spec 4 warns about.
    const outcome = evaluateStages(
      context({
        url: 'https://track.dhl.de/shipment/123',
        documentUrl: 'https://mail.example.com/inbox'
      })
    )
    expect(outcome.action).toBe('continue')
  })

  it('judges a navigation with no document behind it on the redirector alone', () => {
    // A link opened from outside the browser, or typed. There is no site to be "the same site" as, so the
    // same-site exemption cannot apply.
    const outcome = evaluateStages(
      context({ url: 'https://anrdoezrs.net/click-1234-5678', documentUrl: null })
    )
    expect(outcome).toEqual({ action: 'block', reason: 'redirect' })
  })

  it('leaves a navigation alone whose address names no host', () => {
    const outcome = evaluateStages(
      context({
        url: 'file:///Users/me/page.html',
        documentUrl: null
      })
    )
    expect(outcome.action).toBe('continue')
  })

  it('follows only a destination that is a real web address', () => {
    /*
      The parameter is attacker-controlled text. A `javascript:` value must not become a navigation, and one
      that merely *starts* like a web address but does not parse must not be handed to the network stack —
      in both cases the next candidate parameter is tried, and with none left the redirector is blocked.
    */
    const skipped = evaluateStages(
      context({
        url: 'https://out.reddit.com/?url=javascript:alert(1)&u=https%3A%2F%2Fexample.org%2Fstory',
        documentUrl: 'https://news.example.org/article'
      })
    )
    expect(skipped).toEqual({
      action: 'redirect',
      url: 'https://example.org/story',
      reason: 'redirect'
    })

    const unparseable = evaluateStages(
      context({
        url: 'https://out.reddit.com/?url=http%3A%2F%2F',
        documentUrl: 'https://news.example.org/article'
      })
    )
    expect(unparseable).toEqual({ action: 'block', reason: 'redirect' })
  })

  it('does not block a newsletter click host', () => {
    const outcome = evaluateStages(
      context({
        url: 'https://click.newsletter.example.com/story',
        documentUrl: 'https://mail.example.com/inbox'
      })
    )
    expect(outcome.action).toBe('continue')
  })
})

describe('tracking parameter stage', () => {
  it('redirects to the cleaned URL', () => {
    const outcome = evaluateStages(
      context({ url: 'https://example.com/article?utm_source=news&id=1' })
    )
    expect(outcome).toEqual({
      action: 'redirect',
      url: 'https://example.com/article?id=1',
      reason: 'tracking-params'
    })
  })

  it('leaves subresource URLs alone so cache keys and signatures survive', () => {
    const outcome = evaluateStages(
      context({ url: 'https://cdn.example.com/a.js?utm_source=x', resourceType: 'script' })
    )
    expect(outcome.action).toBe('continue')
  })

  it('does nothing when there is nothing to strip', () => {
    const outcome = evaluateStages(context({ url: 'https://example.com/?q=1' }))
    expect(outcome.action).toBe('continue')
  })
})

describe('https upgrade stage', () => {
  it('sends a top-level HTTP navigation to a real interstitial', () => {
    // Spec 4: a real page, not a silent switch.
    const outcome = evaluateStages(context({ url: 'http://example.com/page' }))
    expect(outcome.action).toBe('redirect')
    if (outcome.action !== 'redirect') return
    expect(outcome.url.startsWith('tessera://https-only?target=')).toBe(true)
    expect(interstitialTargetOf(outcome.url)).toBe('http://example.com/page')
  })

  describe('the interstitial redirect', () => {
    function wiring(uiLocale: Locale = 'en'): HttpsOnlyWiring & {
      tokens: ContinueTokens<ContinueGrant>
    } {
      let minted = 0
      return {
        exemptions: new HttpsExemptions(),
        tokens: new ContinueTokens<ContinueGrant>({
          mint: () => `${(minted += 1)}`.padStart(43, 'T'),
          same: (a, b) => a === b,
          now: () => 0
        }),
        uiLocale: () => uiLocale
      }
    }

    it('carries a token bound to the view, and only the token', () => {
      const https = wiring()
      const outcome = evaluateStages(
        context({ url: 'http://example.com/page', webContentsId: 4 }),
        null,
        https
      )
      if (outcome.action !== 'redirect') throw new Error('not redirected')
      const token = interstitialTokenOf(outcome.url)
      expect(token).not.toBeNull()
      // The record behind it holds the full target, for this view and no other.
      expect(https.tokens.redeem(5, token!)).toBeNull()
      const again = evaluateStages(
        context({ url: 'http://example.com/page', webContentsId: 4 }),
        null,
        https
      )
      if (again.action !== 'redirect') throw new Error('not redirected')
      expect(https.tokens.redeem(4, interstitialTokenOf(again.url)!)?.target).toBe(
        'http://example.com/page'
      )
    })

    it('carries no token for a request no view made', () => {
      const outcome = evaluateStages(
        context({ url: 'http://example.com/page', webContentsId: null }),
        null,
        wiring()
      )
      if (outcome.action !== 'redirect') throw new Error('not redirected')
      expect(interstitialTokenOf(outcome.url)).toBeNull()
      expect(interstitialTargetOf(outcome.url)).toBe('http://example.com/page')
    })

    it('carries the interface language, since the page cannot ask for it', () => {
      const outcome = evaluateStages(
        context({ url: 'http://example.com/page' }),
        null,
        wiring('de')
      )
      if (outcome.action !== 'redirect') throw new Error('not redirected')
      expect(new URL(outcome.url).searchParams.get('lang')).toBe('de')
    })

    it('says English when nobody told the pipeline the language', () => {
      const outcome = evaluateStages(context({ url: 'http://example.com/page' }))
      if (outcome.action !== 'redirect') throw new Error('not redirected')
      expect(new URL(outcome.url).searchParams.get('lang')).toBe('en')
    })

    it('is skipped for an exempted host, on its own pages only', () => {
      const https = wiring()
      https.exemptions.add('http://example.com/')
      expect(evaluateStages(context({ url: 'http://example.com/page' }), null, https)).toEqual({
        action: 'continue'
      })
      const foreignImage = context({
        url: 'http://cdn.example.net/a.png',
        resourceType: 'image',
        documentUrl: 'http://example.com/page'
      })
      expect(evaluateStages(foreignImage, null, https)).toEqual({
        action: 'redirect',
        url: 'https://cdn.example.net/a.png',
        reason: 'https-upgrade'
      })
    })

    it('never sends loopback or an address literal to the interstitial', () => {
      const https = wiring()
      for (const url of ['http://localhost/', 'http://app.localhost/', 'http://127.0.0.1/']) {
        expect(evaluateStages(context({ url, webContentsId: 4 }), null, https), url).toEqual({
          action: 'continue'
        })
      }
      // So no token was issued for them either.
      expect(https.tokens.redeem(4, '1'.padStart(43, 'T'))).toBeNull()
    })
  })

  it('upgrades subresources silently', () => {
    const outcome = evaluateStages(
      context({ url: 'http://example.com/a.png', resourceType: 'image' })
    )
    expect(outcome).toEqual({
      action: 'redirect',
      url: 'https://example.com/a.png',
      reason: 'https-upgrade'
    })
  })

  it('leaves loopback alone, which has no certificate to upgrade to', () => {
    const outcome = evaluateStages(context({ url: 'http://localhost:5173/index.html' }))
    expect(outcome.action).toBe('continue')
  })

  it('leaves a bare IP address alone as well', () => {
    /*
      The stage's own comment claimed this and the code did not do it, which cost two separate
      failures nobody would have traced back to an HTTPS setting: a development server on
      `http://127.0.0.1:3000` went to the interstitial, and an image served from a bare address was
      rewritten to `https://` and silently failed.

      No public CA issues a certificate for an address literal, so there is nothing to upgrade to.
    */
    for (const url of [
      'http://127.0.0.1:3000/app',
      'http://192.168.1.10/router',
      'http://10.0.0.5:8080/x.png',
      'http://[::1]:5000/'
    ]) {
      expect(evaluateStages(context({ url })).action, url).toBe('continue')
    }
  })

  it('leaves a bare IP subresource alone, not only the top-level page', () => {
    // The silent half of the same bug: a subresource never reaches the interstitial, so an upgrade
    // here is simply a broken image with nothing to explain it.
    const outcome = evaluateStages(
      context({ url: 'http://127.0.0.1:3000/logo.png', resourceType: 'image' })
    )
    expect(outcome.action).toBe('continue')
  })

  it('still upgrades a hostname that merely contains digits', () => {
    // The guard must key on "is an address", not on "looks numeric": `192.168.example.com` is a
    // perfectly ordinary name that can and should be upgraded.
    const outcome = evaluateStages(context({ url: 'http://192.168.example.com/page' }))
    expect(outcome.action).toBe('redirect')
  })

  it('respects the setting', () => {
    const outcome = evaluateStages(
      context({
        url: 'http://example.com/page',
        settings: withSettings({ 'privacy.httpsOnlyMode': false })
      })
    )
    expect(outcome.action).toBe('continue')
  })
})

describe('stage precedence', () => {
  it('lets telemetry blocking win over parameter stripping', () => {
    // A telemetry URL carrying utm parameters must be blocked, not cleaned and
    // then allowed through.
    const outcome = evaluateStages(
      context({ url: 'https://safebrowsing.googleapis.com/v4?utm_source=x' })
    )
    expect(outcome).toEqual({ action: 'block', reason: 'telemetry' })
  })

  it('cleans parameters before considering an HTTPS upgrade', () => {
    const outcome = evaluateStages(context({ url: 'http://example.com/a?utm_source=x' }))
    expect(outcome.action).toBe('redirect')
    if (outcome.action !== 'redirect') return
    expect(outcome.reason).toBe('tracking-params')
  })
})

/**
 * The wait a page pays so it is not the one page that loads unfiltered.
 *
 * Startup does not await the filter compile any more — the window opens while the lists are still
 * being read — and `session.restoreAfterCrash` is on by default, so a restored session puts real
 * navigations on the wire in that gap. These pin both halves of the answer: a top-level navigation
 * waits, and it waits for a bounded time.
 */
describe('holding navigations until the lists compile', () => {
  let release: (() => void) | null = null

  afterEach(() => {
    // The hold is process-wide, so a test that left one on would hang the next one.
    release?.()
    release = null
    vi.useRealTimers()
  })

  function listenerOnHeldPipeline(): (details: unknown, callback: (r: unknown) => void) => void {
    const registrations: Array<(details: unknown, callback: (r: unknown) => void) => void> = []
    const session = {
      webRequest: {
        onBeforeRequest(listener: unknown) {
          if (listener !== null) {
            registrations.push(
              listener as (details: unknown, callback: (r: unknown) => void) => void
            )
          }
        }
      }
    }
    release = holdMainFrameRequests()
    installRequestPipeline({
      session: session as never,
      getSettings: () => defaultSettings(),
      filterEngine: null
    })
    const listener = registrations[0]
    if (listener === undefined) throw new Error('no listener registered')
    return listener
  }

  it('holds a top-level navigation until the first compile', async () => {
    const listener = listenerOnHeldPipeline()
    const answer = vi.fn()
    listener({ url: 'https://example.com/', resourceType: 'mainFrame', method: 'GET' }, answer)

    // A microtask turn is all a request that was *not* held would need.
    await Promise.resolve()
    expect(answer).not.toHaveBeenCalled()

    release?.()
    release = null
    await vi.waitFor(() => {
      expect(answer).toHaveBeenCalledWith({})
    })
  })

  it('does not hold a subresource', () => {
    /*
      And answers it synchronously, which is the point rather than an implementation detail: a
      subresource is fetched because a document asked for it, so the navigation it belongs to has
      already paid the wait. Holding it as well would be a second delay for nothing.
    */
    const listener = listenerOnHeldPipeline()
    const answer = vi.fn()
    listener({ url: 'https://example.com/app.js', resourceType: 'script', method: 'GET' }, answer)
    expect(answer).toHaveBeenCalledWith({})
  })

  it('lets the navigation through after 750ms even if nothing ever compiles', async () => {
    vi.useFakeTimers()
    const listener = listenerOnHeldPipeline()
    const answer = vi.fn()
    listener({ url: 'https://example.com/', resourceType: 'mainFrame', method: 'GET' }, answer)

    await vi.advanceTimersByTimeAsync(749)
    expect(answer).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(answer).toHaveBeenCalledWith({})
  })

  it('still applies the stages to a request it held', async () => {
    // The wait must not turn into a bypass: the request is judged when it resumes, not waved through.
    const listener = listenerOnHeldPipeline()
    const answer = vi.fn()
    listener(
      { url: 'https://example.com/a?utm_source=x', resourceType: 'mainFrame', method: 'GET' },
      answer
    )
    release?.()
    release = null
    await vi.waitFor(() => {
      expect(answer).toHaveBeenCalledWith({ redirectURL: 'https://example.com/a' })
    })
  })

  it('does not let a release from an earlier hold open the one after it', async () => {
    /*
      "Calling the release twice is harmless" has to hold across holds as well. A release kept from a
      first subscription and called again once a second one is waiting must not clear the second gate —
      or navigations would stop waiting for lists that have not compiled yet.
    */
    const stale = holdMainFrameRequests()
    stale()
    const listener = listenerOnHeldPipeline()
    stale()

    const answer = vi.fn()
    listener({ url: 'https://example.com/', resourceType: 'mainFrame', method: 'GET' }, answer)
    await Promise.resolve()
    expect(answer, 'the stale release opened the current gate').not.toHaveBeenCalled()

    release?.()
    release = null
    await vi.waitFor(() => {
      expect(answer).toHaveBeenCalledWith({})
    })
  })
})

/**
 * The HTTPS stage as the installed listener runs it: the view id from Electron's `details`, the language
 * from the registry, and the exemptions of the session the listener was installed on (KTD3, AE2).
 */
describe('the HTTPS stage on an installed session', () => {
  type Listener = (details: unknown, callback: (r: unknown) => void) => void

  function install(uiLocale?: () => Locale): { session: object; listener: Listener } {
    const registered: Listener[] = []
    const session = {
      webRequest: {
        onBeforeRequest(listener: Listener | null) {
          if (listener !== null) registered.push(listener)
        }
      }
    }
    installRequestPipeline({
      session: session as never,
      getSettings: () => defaultSettings(),
      filterEngine: null,
      ...(uiLocale === undefined ? {} : { uiLocale })
    })
    const listener = registered[0]
    if (listener === undefined) throw new Error('no listener registered')
    return { session, listener }
  }

  function answer(listener: Listener, details: Record<string, unknown>): { redirectURL?: string } {
    const callback = vi.fn()
    listener({ method: 'GET', resourceType: 'mainFrame', ...details }, callback)
    expect(callback).toHaveBeenCalledTimes(1)
    return callback.mock.calls[0]![0] as { redirectURL?: string }
  }

  it('binds the token to the requesting view and names the interface language', () => {
    const { listener } = install(() => 'de')
    const response = answer(listener, { url: 'http://printer.lan/', webContentsId: 12 })
    const redirect = response.redirectURL ?? ''
    expect(interstitialTargetOf(redirect)).toBe('http://printer.lan/')
    expect(interstitialTokenOf(redirect)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(new URL(redirect).searchParams.get('lang')).toBe('de')
  })

  it('offers no token for a request with no view, and speaks English by default', () => {
    const { listener } = install()
    const redirect = answer(listener, { url: 'http://printer.lan/' }).redirectURL ?? ''
    expect(interstitialTokenOf(redirect)).toBeNull()
    expect(new URL(redirect).searchParams.get('lang')).toBe('en')
  })

  it('reads the exemptions of its own session and no other', () => {
    const normal = install()
    const privateWindow = install()
    httpsExemptionsFor(privateWindow.session).add('http://printer.lan/')

    expect(
      answer(privateWindow.listener, { url: 'http://printer.lan/', webContentsId: 3 })
    ).toEqual({})
    expect(
      answer(normal.listener, { url: 'http://printer.lan/', webContentsId: 4 }).redirectURL
    ).toMatch(/^tessera:\/\/https-only\?/)
  })
})

/**
 * The `kill-switch` stage and its wait (U13, KTD8).
 *
 * A gate stands in for `main/session/proxy.ts`: it answers per address, and `settle` is the promise the
 * listener waits on. `tests/session-proxy.test.ts` runs the same listener over the real gate.
 */
describe('the kill-switch stage', () => {
  type Listener = (details: unknown, callback: (r: unknown) => void) => void

  const systemMode = withSettings({ 'network.proxyMode': 'system', 'network.killSwitch': true })

  function gate(verdicts: Record<string, KillSwitchVerdict>): KillSwitchGate & {
    settle: ReturnType<typeof vi.fn>
    answer(url: string, verdict: KillSwitchVerdict): void
  } {
    let wake = (): void => {}
    const table = { ...verdicts }
    return {
      verdict: (url) => table[url] ?? 'unknown',
      settle: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            wake = resolve
          })
      ),
      answer(url, verdict) {
        table[url] = verdict
        wake()
      }
    }
  }

  function listen(
    killSwitch: KillSwitchGate,
    settings: SettingsSnapshot = systemMode,
    onBlockedNavigation = vi.fn()
  ): Listener {
    const registered: Listener[] = []
    const session = {
      webRequest: {
        onBeforeRequest(listener: Listener | null) {
          if (listener !== null) registered.push(listener)
        }
      }
    }
    installRequestPipeline({
      session: session as never,
      getSettings: () => settings,
      filterEngine: null,
      killSwitch,
      hooks: { onBlockedNavigation }
    })
    return registered[0]!
  }

  it('cancels a main frame whose origin may leave directly, naming the stage', () => {
    const blocked = vi.fn()
    const listener = listen(gate({ 'https://example.com/': 'block' }), systemMode, blocked)
    const answer = vi.fn()
    listener(
      { url: 'https://example.com/', resourceType: 'mainFrame', method: 'GET', webContentsId: 7 },
      answer
    )
    expect(answer).toHaveBeenCalledWith({ cancel: true })
    // The id U9 maps to the `killSwitch` source.
    expect(blocked).toHaveBeenCalledWith(7, 'kill-switch')
  })

  it('lets through what the gate passes', () => {
    const listener = listen(gate({ 'https://example.com/': 'pass' }))
    const answer = vi.fn()
    listener({ url: 'https://example.com/', resourceType: 'mainFrame', method: 'GET' }, answer)
    expect(answer).toHaveBeenCalledWith({})
  })

  it('does nothing with the kill switch off', () => {
    const off = withSettings({ 'network.proxyMode': 'system', 'network.killSwitch': false })
    const fake = gate({ 'https://example.com/': 'block' })
    const answer = vi.fn()
    listen(fake, off)({ url: 'https://example.com/', resourceType: 'mainFrame' }, answer)
    expect(answer).toHaveBeenCalledWith({})
    expect(fake.settle).not.toHaveBeenCalled()
  })

  it('holds a request with no answer yet until the gate has one, then judges it', async () => {
    const fake = gate({})
    const listener = listen(fake)
    const answer = vi.fn()
    listener({ url: 'https://example.com/', resourceType: 'mainFrame', method: 'GET' }, answer)
    await Promise.resolve()
    expect(answer).not.toHaveBeenCalled()
    fake.answer('https://example.com/', 'block')
    await vi.waitFor(() => {
      expect(answer).toHaveBeenCalledWith({ cancel: true })
    })
  })

  it('holds a foreign subresource too, and never lets it through unanswered', async () => {
    const fake = gate({})
    const listener = listen(fake)
    const answer = vi.fn()
    listener({ url: 'wss://tracker.example/s', resourceType: 'webSocket', method: 'GET' }, answer)
    await Promise.resolve()
    expect(answer).not.toHaveBeenCalled()
    // The wait is over and there is still no answer: a deadline, an error. Cancelled.
    fake.answer('other', 'pass')
    await vi.waitFor(() => {
      expect(answer).toHaveBeenCalledWith({ cancel: true })
    })
  })

  it('derives the origin once per request and hands it to the gate with the address', async () => {
    // `ProxyGate` would otherwise parse the address again on every call: before the wait and after it.
    const calls: [string, string | undefined][] = []
    const fake = gate({})
    const listener = listen({
      verdict: (url, key) => {
        calls.push([url, key])
        return fake.verdict(url)
      },
      settle: (url, key) => {
        calls.push([url, key])
        return fake.settle(url)
      }
    })
    const answer = vi.fn()
    const url = 'https://example.com/a?b'
    listener({ url, resourceType: 'script', method: 'GET' }, answer)
    fake.answer(url, 'pass')
    await vi.waitFor(() => {
      expect(answer).toHaveBeenCalledWith({})
    })
    // Asked, waited on, asked again — each time with the key the listener derived, never without one.
    expect(calls).toEqual([
      [url, 'https://example.com'],
      [url, 'https://example.com'],
      [url, 'https://example.com']
    ])
  })

  it('leaves tessera: and file: alone', () => {
    const fake = gate({})
    const listener = listen(fake)
    for (const url of ['tessera://settings', 'file:///tmp/a.html']) {
      const answer = vi.fn()
      listener({ url, resourceType: 'mainFrame', method: 'GET' }, answer)
      expect(answer, url).toHaveBeenCalledWith({})
    }
    expect(fake.settle).not.toHaveBeenCalled()
  })

  it('fails closed when no gate was wired', () => {
    const outcome = evaluateStages(context({ settings: systemMode }))
    expect(outcome).toEqual({ action: 'block', reason: 'kill-switch' })
  })

  it('runs before every other stage', () => {
    // A tracking parameter would otherwise redirect first, and the kill switch judge only the second hop.
    const outcome = evaluateStages(
      context({ url: 'https://example.com/?utm_source=x', settings: systemMode })
    )
    expect(outcome.action).toBe('block')
  })

  it('waits for both the proxy and the first compile when both are pending', async () => {
    const release = holdMainFrameRequests()
    const fake = gate({})
    const listener = listen(fake)
    const answer = vi.fn()
    listener({ url: 'https://example.com/', resourceType: 'mainFrame', method: 'GET' }, answer)
    fake.answer('https://example.com/', 'pass')
    await Promise.resolve()
    await Promise.resolve()
    expect(answer).not.toHaveBeenCalled()
    release()
    await vi.waitFor(() => {
      expect(answer).toHaveBeenCalledWith({})
    })
  })

  describe('kill switch only, as the updater gets it', () => {
    function only(killSwitch: KillSwitchGate, settings = systemMode): Listener {
      const registered: Listener[] = []
      const session = {
        webRequest: {
          onBeforeRequest(listener: Listener | null) {
            if (listener !== null) registered.push(listener)
          }
        }
      }
      const dispose = installKillSwitchOnly({
        session: session as never,
        getSettings: () => settings,
        killSwitch
      })
      expect(typeof dispose).toBe('function')
      return registered[0]!
    }

    it('cancels a fetch whose answer contains DIRECT', () => {
      const answer = vi.fn()
      only(gate({ 'https://github.com/x': 'block' }))(
        { url: 'https://github.com/x', resourceType: 'other', method: 'GET' },
        answer
      )
      expect(answer).toHaveBeenCalledWith({ cancel: true })
    })

    it('runs none of the other stages', () => {
      // A telemetry host is the telemetry stage's business on a page's session, not the updater's.
      const answer = vi.fn()
      only(gate({ 'https://clients2.google.com/x': 'pass' }))(
        { url: 'https://clients2.google.com/x', resourceType: 'other', method: 'GET' },
        answer
      )
      expect(answer).toHaveBeenCalledWith({})
    })

    it('waits like the full pipeline does', async () => {
      const fake = gate({})
      const answer = vi.fn()
      only(fake)({ url: 'https://github.com/x', resourceType: 'other', method: 'GET' }, answer)
      await Promise.resolve()
      expect(answer).not.toHaveBeenCalled()
      fake.answer('https://github.com/x', 'pass')
      await vi.waitFor(() => {
        expect(answer).toHaveBeenCalledWith({})
      })
    })
  })
})

describe('a session without a kill-switch gate', () => {
  it('refuses every guarded address and has nothing to wait for', async () => {
    // Wiring that forgot the gate must look like a dead proxy, never like a direct connection.
    expect(NO_GATE.verdict('https://example.com/')).toBe('block')
    expect(NO_GATE.verdict('ws://example.com:8080/')).toBe('block')
    await expect(NO_GATE.settle('https://example.com/')).resolves.toBeUndefined()
  })
})
