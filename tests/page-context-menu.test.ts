import { describe, expect, it, vi } from 'vitest'
import {
  MAX_SELECTION_LABEL,
  pageContextMenuTemplate,
  type PageContextMenuDeps,
  type PageContextTarget
} from '@main/menu/page-context-items.js'
import type { MenuItemConstructorOptions } from 'electron'
import {
  blockerMenuTemplate,
  ruleMenuLabel,
  siteRules,
  type BlockerMenuDeps
} from '@main/menu/blocker-menu-items.js'
import type { UserRule } from '@shared/filters/user-rules.js'
import { resolveOmniboxInput } from '@shared/url/omnibox.js'

/**
 * What a right-click offers, and what it must not offer.
 *
 * Every decision in these two templates can be wrong while still producing a menu that looks entirely
 * ordinary — an item missing where it was needed, or present where it does harm. The ones that matter:
 * "block this element" must not appear on a page where a rule cannot be keyed, must not appear inside a text
 * field, and must not appear when the blocker is off, because in all three cases it would arm a mode that
 * then does nothing.
 */

function target(overrides: Partial<PageContextTarget> = {}): PageContextTarget {
  return {
    linkUrl: '',
    srcUrl: '',
    selectionText: '',
    isEditable: false,
    pageUrl: 'https://example.com/page',
    ...overrides
  }
}

function pageMenu(overrides: Partial<PageContextMenuDeps> = {}): PageContextMenuDeps {
  return {
    locale: 'en',
    target: target(),
    canGoBack: true,
    canGoForward: false,
    blockerEnabled: true,
    canFillPassword: false,
    onBack: vi.fn(),
    onForward: vi.fn(),
    onReload: vi.fn(),
    onOpenLinkInNewTab: vi.fn(),
    onCopy: vi.fn(),
    onSearchFor: vi.fn(),
    onBlockElement: vi.fn(),
    onFillPassword: vi.fn(),
    onInspect: vi.fn(),
    ...overrides
  }
}

/**
 * Clicks the item with this label, or fails.
 *
 * Added after a mutation run: every test here asserted *which* items appear and none clicked one, so replacing
 * any handler body with `() => undefined` survived. A menu whose items are all present and all inert is exactly
 * the failure a label assertion cannot see.
 */
function click(items: ReturnType<typeof pageContextMenuTemplate>, label: string): void {
  const item = items.find((candidate) => candidate.label === label)
  if (item?.click === undefined) throw new Error(`no clickable item labelled ${label}`)
  // The template's handlers take no arguments; Electron's signature is wider.
  ;(item.click as () => void)()
}

/** The labels, with separators dropped — what a person actually reads. */
function labels(
  // Both templates return `MenuItemConstructorOptions[]`, so one name covers both.
  items: ReturnType<typeof pageContextMenuTemplate>
): string[] {
  return items
    .filter((item) => item.type !== 'separator')
    .map((item) => (typeof item.label === 'string' ? item.label : ''))
}

describe('offering to fill in a saved password', () => {
  /*
    Autofill U7: the right-click route to the same picker the toolbar key opens. Offered only where
    the page's own report says a fillable password field has the caret — which a right-click on the
    field has just put there — and absent everywhere else rather than greyed out.
  */
  it('is absent from a page without a fillable field under the caret', () => {
    expect(labels(pageContextMenuTemplate(pageMenu()))).not.toContain('Fill In Saved Password')
  })

  it('comes first on a fillable field, and opens the picker', () => {
    const onFillPassword = vi.fn()
    const items = pageContextMenuTemplate(
      pageMenu({ canFillPassword: true, target: target({ isEditable: true }), onFillPassword })
    )

    expect(labels(items)[0]).toBe('Fill In Saved Password')
    click(items, 'Fill In Saved Password')
    expect(onFillPassword).toHaveBeenCalledOnce()
  })

  it('is named in German from the same table as the menu bar’s item', () => {
    const items = pageContextMenuTemplate(pageMenu({ locale: 'de', canFillPassword: true }))

    expect(labels(items)[0]).toBe('Gespeichertes Passwort einsetzen')
  })
})

describe('offering to block an element', () => {
  it('offers it on an ordinary page', () => {
    expect(labels(pageContextMenuTemplate(pageMenu()))).toContain('Block element…')
  })

  it('does not offer it on an internal page', () => {
    /*
      A picked rule is keyed on a registrable domain, and an internal page must never be filtered by one — the
      user could hide the switch that undoes it. Absent rather than greyed out: an item disabled on every
      internal page teaches the user it is broken, where one that is simply not there reads as not applicable.
    */
    const items = pageContextMenuTemplate(
      pageMenu({ target: target({ pageUrl: 'tessera://settings' }) })
    )
    expect(labels(items)).not.toContain('Block element…')
  })

  it('does not offer it on a page with no host at all', () => {
    for (const pageUrl of [
      'about:blank',
      'data:text/html,<p>x',
      'file:///tmp/page.html',
      'nonsense'
    ]) {
      const items = pageContextMenuTemplate(pageMenu({ target: target({ pageUrl }) }))
      expect(labels(items), pageUrl).not.toContain('Block element…')
    }
  })

  it('does not offer it inside a text field', () => {
    // Somebody right-clicking a textarea wants their text. An item that arms a click-to-hide mode over the
    // field they are typing in is a trap, not a feature.
    const items = pageContextMenuTemplate(pageMenu({ target: target({ isEditable: true }) }))
    expect(labels(items)).not.toContain('Block element…')
  })

  it('does not offer it when the blocker is switched off', () => {
    // The rule would be written and nothing would apply it, which is worse than not offering: the user would
    // believe the element was blocked.
    const items = pageContextMenuTemplate(pageMenu({ blockerEnabled: false }))
    expect(labels(items)).not.toContain('Block element…')
  })
})

describe('what each item actually does', () => {
  it('navigates the tab the menu was opened on', () => {
    const onBack = vi.fn()
    const onForward = vi.fn()
    const onReload = vi.fn()
    const items = pageContextMenuTemplate(
      pageMenu({ onBack, onForward, onReload, canGoForward: true })
    )

    click(items, 'Back')
    click(items, 'Forward')
    click(items, 'Reload')
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onForward).toHaveBeenCalledTimes(1)
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('opens the link that was clicked, not the page', () => {
    // The argument is the point: a handler that passed the page address would compile, look right in the menu,
    // and open the wrong thing.
    const onOpenLinkInNewTab = vi.fn()
    const items = pageContextMenuTemplate(
      pageMenu({ target: target({ linkUrl: 'https://other.example/x' }), onOpenLinkInNewTab })
    )
    click(items, 'Open link in new tab')
    expect(onOpenLinkInNewTab).toHaveBeenCalledWith('https://other.example/x')
  })

  it('copies the link address, and separately the image address', () => {
    const onCopy = vi.fn()
    click(
      pageContextMenuTemplate(
        pageMenu({ target: target({ linkUrl: 'https://a.example/' }), onCopy })
      ),
      'Copy link address'
    )
    expect(onCopy).toHaveBeenLastCalledWith('https://a.example/')

    click(
      pageContextMenuTemplate(
        pageMenu({ target: target({ srcUrl: 'https://cdn.example/i.png' }), onCopy })
      ),
      'Copy image address'
    )
    expect(onCopy).toHaveBeenLastCalledWith('https://cdn.example/i.png')
  })

  it('searches for the whole selection, not the shortened label', () => {
    /*
      The label is truncated for the menu; the *search* must not be. A handler that passed the shortened text
      would look correct in every screenshot and quietly search for half a sentence.
    */
    const long = 'the quick brown fox jumps over the lazy dog and keeps going'
    const onSearchFor = vi.fn()
    const items = pageContextMenuTemplate(
      pageMenu({ target: target({ selectionText: long }), onSearchFor })
    )
    const label = labels(items).find((text) => text.startsWith('Search for'))
    click(items, label ?? '')
    expect(onSearchFor).toHaveBeenCalledWith(long)
  })

  it('copies the selection verbatim, including its whitespace', () => {
    // The label collapses whitespace so a two-line selection fits one row. What is copied must not be collapsed:
    // the user selected that text and expects it back.
    const onCopy = vi.fn()
    const items = pageContextMenuTemplate(
      pageMenu({ target: target({ selectionText: '  two\n  lines  ' }), onCopy })
    )
    click(items, 'Copy')
    expect(onCopy).toHaveBeenCalledWith('  two\n  lines  ')
  })

  it('arms the picker, and opens the inspector', () => {
    const onBlockElement = vi.fn()
    const onInspect = vi.fn()
    const items = pageContextMenuTemplate(pageMenu({ onBlockElement, onInspect }))
    click(items, 'Block element…')
    click(items, 'Inspect')
    expect(onBlockElement).toHaveBeenCalledTimes(1)
    expect(onInspect).toHaveBeenCalledTimes(1)
  })
})

describe('an address that came out of the page', () => {
  /*
    Both items make the *core* load something, and `navigation-policy.ts` judges only what a page does by
    itself — so the menu is the last place that can tell a web address from a local file.
  */
  const openLinkItem = 'Open link in new tab'

  /** Where "Search for …" ends up: the click, then the resolver `navigateFromInput` hands the text to. */
  function searchDestination(selectionText: string): string | null {
    const onSearchFor = vi.fn<(text: string) => void>()
    const items = pageContextMenuTemplate(
      pageMenu({ target: target({ selectionText }), onSearchFor })
    )
    click(items, labels(items).find((text) => text.startsWith('Search for')) ?? '')
    const input = onSearchFor.mock.calls[0]?.[0] ?? ''
    return resolveOmniboxInput(input, { engine: 'duckduckgo', customUrl: '' })
  }

  const refused = [
    'file:///tmp/page.html',
    'FILE:///tmp/page.html',
    'file://server/share/page.html',
    'tessera://settings',
    'javascript:alert(1)',
    'data:text/html,<p>x',
    'about:blank',
    'view-source:file:///tmp/page.html'
  ]

  it.each([...refused, '\\\\server\\share\\page.html', '//server/share/page.html'])(
    'searches for a selected %s instead of opening it',
    (text) => {
      expect(searchDestination(text)).toBe(`https://duckduckgo.com/?q=${encodeURIComponent(text)}`)
    }
  )

  it('is not talked round by whitespace a parser drops', () => {
    // The no-break space and the byte order mark are trimmed by the classifier and not by `new URL`.
    for (const text of [
      '  file:///tmp/page.html\n',
      'file:\n///tmp/page.html',
      '\u00a0file:///tmp/page.html',
      '\ufefffile:///tmp/page.html'
    ]) {
      expect(searchDestination(text), JSON.stringify(text)).toMatch(/^https:\/\/duckduckgo\.com\//)
    }
  })

  it.each([
    ['https://other.example/x', 'https://other.example/x'],
    ['http://other.example/x', 'http://other.example/x'],
    ['other.example/x', 'https://other.example/x'],
    ['localhost:5173', 'https://localhost:5173']
  ])('still opens a selected %s', (text, address) => {
    expect(searchDestination(text)).toBe(address)
  })

  it.each([...refused, 'nonsense'])('does not offer to open a link to %s', (linkUrl) => {
    const items = labels(pageContextMenuTemplate(pageMenu({ target: target({ linkUrl }) })))
    expect(items).not.toContain(openLinkItem)
    // Copying loads nothing, and it is how somebody finds out where such a link points.
    expect(items).toContain('Copy link address')
  })

  it.each(['https://other.example/x', 'http://other.example/x'])(
    'still offers to open a link to %s',
    (linkUrl) => {
      const items = labels(pageContextMenuTemplate(pageMenu({ target: target({ linkUrl }) })))
      expect(items).toContain(openLinkItem)
    }
  )
})

describe('what a right-click was probably for', () => {
  it('puts a link its own actions above navigation', () => {
    /*
      Order as a claim about intent. A menu whose first item is "Back" when the user right-clicked a link has
      misread them, and on a platform where the first item is pre-highlighted that misreading is one Return
      away from losing the page.
    */
    const items = labels(
      pageContextMenuTemplate(pageMenu({ target: target({ linkUrl: 'https://other.example/' }) }))
    )
    expect(items.indexOf('Open link in new tab')).toBeLessThan(items.indexOf('Back'))
  })

  it('offers one copy-address item, not two, for a linked image', () => {
    // Two "copy address" rows one above the other, for two different addresses, is a choice nobody can make
    // correctly at a glance.
    const items = labels(
      pageContextMenuTemplate(
        pageMenu({
          target: target({ linkUrl: 'https://other.example/', srcUrl: 'https://cdn.example/i.png' })
        })
      )
    )
    expect(items).toContain('Copy link address')
    expect(items).not.toContain('Copy image address')
  })

  it('offers the image address when the image is not a link', () => {
    const items = labels(
      pageContextMenuTemplate(pageMenu({ target: target({ srcUrl: 'https://cdn.example/i.png' }) }))
    )
    expect(items).toContain('Copy image address')
  })

  it('shortens a long selection instead of putting a paragraph in a menu', () => {
    const long = 'the quick brown fox jumps over the lazy dog and keeps going for quite a while'
    const items = labels(
      pageContextMenuTemplate(pageMenu({ target: target({ selectionText: long }) }))
    )
    const search = items.find((label) => label.startsWith('Search for'))
    expect(search).toBeDefined()
    expect(search?.length, search).toBeLessThan(50)
    expect(search).toContain('…')
  })

  it('leaves a short selection intact', () => {
    const items = labels(
      pageContextMenuTemplate(pageMenu({ target: target({ selectionText: 'fox' }) }))
    )
    expect(items).toContain('Search for “fox”')
  })

  it('shortens at exactly one character past the limit and not before', () => {
    /*
      The boundary, pinned. A mutation run showed `<=` and `- 1` both surviving here, which means the previous
      tests proved *that* a long selection is shortened and said nothing about where — so the label could have
      been one character longer or shorter than intended and nothing would have noticed.
    */
    const exact = 'x'.repeat(MAX_SELECTION_LABEL)
    const oneOver = 'x'.repeat(MAX_SELECTION_LABEL + 1)

    const untouched = labels(
      pageContextMenuTemplate(pageMenu({ target: target({ selectionText: exact }) }))
    ).find((text) => text.startsWith('Search for'))
    expect(untouched).toBe(`Search for “${exact}”`)

    const shortened = labels(
      pageContextMenuTemplate(pageMenu({ target: target({ selectionText: oneOver }) }))
    ).find((text) => text.startsWith('Search for'))
    // One character short of the limit, plus the ellipsis.
    expect(shortened).toBe(`Search for “${'x'.repeat(MAX_SELECTION_LABEL - 1)}…”`)
  })

  it('collapses whitespace in a selection', () => {
    // A selection spanning two lines carries a newline, and a newline in a native menu label is either
    // ignored or breaks the row depending on the platform.
    const items = labels(
      pageContextMenuTemplate(pageMenu({ target: target({ selectionText: '  two\n  lines  ' }) }))
    )
    expect(items).toContain('Search for “two lines”')
  })

  it('disables navigation that cannot happen', () => {
    const items = pageContextMenuTemplate(pageMenu({ canGoBack: false, canGoForward: false }))
    const back = items.find((item) => item.label === 'Back')
    expect(back?.enabled).toBe(false)
  })

  it('always offers inspect', () => {
    // The one item that works everywhere, including on a page where nothing else applies.
    const items = labels(
      pageContextMenuTemplate(pageMenu({ target: target({ pageUrl: 'about:blank' }) }))
    )
    expect(items).toContain('Inspect')
  })
})

/**
 * Three rules, all scoped to the host the fixture menu is opened over.
 *
 * Scoped rather than global on purpose: the menu only lists rules that apply to the site in front of the
 * user, so a fixture of unscoped rules would produce an empty list and every assertion below would pass
 * for the wrong reason. `createdAt` descends with the array so "newest first" is testable.
 */
function userRules(): UserRule[] {
  return [
    { id: 'r1', text: 'shop.example##.banner-ad', enabled: true, createdAt: 300, origin: 'picker' },
    {
      id: 'r2',
      text: 'shop.example##.sponsored',
      enabled: false,
      createdAt: 200,
      origin: 'picker'
    },
    { id: 'r3', text: 'example.com##.newsletter', enabled: true, createdAt: 100, origin: 'manual' }
  ]
}

function blocker(overrides: Partial<BlockerMenuDeps> = {}): BlockerMenuDeps {
  return {
    locale: 'en',
    blockedOnPage: 12,
    userRules: userRules(),
    blockerEnabled: true,
    host: 'shop.example',
    blockerEnabledOnSite: true,
    onBlockElement: vi.fn(),
    onOpenSettings: vi.fn(),
    onRefreshLists: vi.fn(),
    onSetBlockerEnabled: vi.fn(),
    onSetBlockerEnabledOnSite: vi.fn(),
    onSetRuleEnabled: vi.fn(),
    onRemoveRules: vi.fn(),
    ...overrides
  }
}

/** The submenu behind "My rules", which is where see/disable/delete live. */
function rulesSubmenu(deps: BlockerMenuDeps = blocker()): MenuItemConstructorOptions[] {
  const entry = blockerMenuTemplate(deps).find((item) =>
    typeof item.label === 'string' ? item.label.startsWith('My rules') : false
  )
  const submenu = entry?.submenu
  if (!Array.isArray(submenu)) throw new Error('My rules has no submenu')
  return submenu
}

describe('the blocker badge menu', () => {
  it('answers the question that made the user open it', () => {
    // In the menu rather than only in a tooltip, because a tooltip cannot be reached from the keyboard.
    const first = blockerMenuTemplate(blocker())[0]
    expect(first?.label).toBe('12 requests blocked on this page')
    expect(first?.enabled, 'the count is a statement, not a command').toBe(false)
  })

  it('states whether blocking is on rather than only offering to change it', () => {
    /*
      A checkbox, not a command. Somebody who switched the blocker off to fix one page and forgot has a wrong
      idea of why their adverts came back — and "Blocking enabled ✓" answers that without them having to
      remember.
    */
    const on = blockerMenuTemplate(blocker()).find((item) => item.label === 'Blocking enabled')
    expect(on?.type).toBe('checkbox')
    expect(on?.checked).toBe(true)

    const off = blockerMenuTemplate(blocker({ blockerEnabled: false })).find(
      (item) => item.label === 'Blocking enabled'
    )
    expect(off?.checked).toBe(false)
  })

  it('keeps the off switch reachable when the blocker is already off', () => {
    // The one item that must never disappear with the feature: a blocker with no visible way back on is a
    // blocker people uninstall.
    const items = blockerMenuTemplate(blocker({ blockerEnabled: false, host: null }))
    expect(labels(items)).toContain('Blocking enabled')
  })

  it('hides element picking where it could not work, and keeps everything else', () => {
    const items = labels(blockerMenuTemplate(blocker({ host: null })))
    expect(items).not.toContain('Block element…')
    expect(items).toContain('Update filter lists now')
    expect(items).toContain('Blocking enabled')
  })

  it('says nothing was blocked rather than reporting zero', () => {
    /*
      The button is in the address bar on every page now, so this is the label most pages get. "0 requests
      blocked on this page" reads as a fault report about the correct and expected state of a well-behaved
      site.
    */
    const first = blockerMenuTemplate(blocker({ blockedOnPage: 0 }))[0]
    expect(first?.label).toBe('Nothing blocked on this page')
  })

  it('does what each of its items says', () => {
    // Same gap the page menu had: every assertion here checked labels and none clicked, so a handler replaced by
    // `() => undefined` survived. The off switch is the one that matters most — a menu that displays the state
    // correctly and cannot change it is worse than no menu.
    const onBlockElement = vi.fn()
    const onRefreshLists = vi.fn()
    const onSetBlockerEnabled = vi.fn()
    const items = blockerMenuTemplate(
      blocker({ onBlockElement, onRefreshLists, onSetBlockerEnabled })
    )

    click(items, 'Block element…')
    click(items, 'Update filter lists now')
    click(items, 'Blocking enabled')

    expect(onBlockElement).toHaveBeenCalledTimes(1)
    expect(onRefreshLists).toHaveBeenCalledTimes(1)
    // Toggled, not set: clicking a checked box must switch it off. `true` here would mean the box could only
    // ever be turned on, which reads as the menu ignoring the click.
    expect(onSetBlockerEnabled).toHaveBeenCalledWith(false)
  })

  it('turns blocking back on from the unchecked state', () => {
    const onSetBlockerEnabled = vi.fn()
    click(
      blockerMenuTemplate(blocker({ blockerEnabled: false, host: null, onSetBlockerEnabled })),
      'Blocking enabled'
    )
    expect(onSetBlockerEnabled).toHaveBeenCalledWith(true)
  })
})

describe('the per-site off switch, which is what makes the global one safe', () => {
  /**
   * This file's own docblock argued that a blocker with no visible off switch for the current site is a
   * blocker people uninstall — and the menu had only the *global* switch. So fixing one broken page meant
   * switching filtering off everywhere and remembering to put it back, which nobody does.
   */
  it("states the site's state as a checkbox", () => {
    const on = blockerMenuTemplate(blocker()).find((item) => item.label === 'Blocking on this site')
    expect(on?.type).toBe('checkbox')
    expect(on?.checked).toBe(true)

    const off = blockerMenuTemplate(blocker({ blockerEnabledOnSite: false })).find(
      (item) => item.label === 'Blocking on this site'
    )
    expect(off?.checked).toBe(false)
  })

  it('switches the site off, keyed on the host it was opened over', () => {
    const onSetBlockerEnabledOnSite = vi.fn()
    click(blockerMenuTemplate(blocker({ onSetBlockerEnabledOnSite })), 'Blocking on this site')
    expect(onSetBlockerEnabledOnSite).toHaveBeenCalledWith('shop.example', false)
  })

  it('switches it back on from the unchecked state', () => {
    const onSetBlockerEnabledOnSite = vi.fn()
    click(
      blockerMenuTemplate(blocker({ blockerEnabledOnSite: false, onSetBlockerEnabledOnSite })),
      'Blocking on this site'
    )
    expect(onSetBlockerEnabledOnSite).toHaveBeenCalledWith('shop.example', true)
  })

  it('is absent rather than disabled where there is no host to key it on', () => {
    // An internal page, a `file:` document. A checkbox that cannot be clicked invites the reading that
    // blocking is off here, which would be a false statement about the one thing this menu is for.
    expect(labels(blockerMenuTemplate(blocker({ host: null })))).not.toContain(
      'Blocking on this site'
    )
  })

  it('never claims a site is filtered while the blocker is off entirely', () => {
    /*
      The one combination that could produce a lie. With the global switch off, nothing is blocked
      anywhere — so a checked "Blocking on this site" would be the only statement in this menu that is
      simply untrue, and it is the statement somebody debugging a page would read first.
    */
    const item = blockerMenuTemplate(blocker({ blockerEnabled: false })).find(
      (candidate) => candidate.label === 'Blocking on this site'
    )
    expect(item?.checked).toBe(false)
    expect(item?.enabled, 'the site switch is offered while it could do nothing').toBe(false)
  })
})

describe("the user's own rules, which nothing could show before", () => {
  /**
   * `user-rules.ts` states the requirement: *"The three operations that matter are not 'add': they are
   * see, disable, delete."* All three had core handlers — `userrules:list`, `userrules:setEnabled`,
   * `userrules:remove` — and no caller anywhere in the application. So the element picker could write
   * rules and no surface could show one, switch one off, or remove it: a rule that hid the wrong thing
   * was permanent and unfindable.
   */
  it("lists this site's rules, newest first", () => {
    const items = labels(rulesSubmenu())
    expect(items.slice(0, 2)).toEqual(['shop.example##.banner-ad', 'shop.example##.sponsored'])
  })

  it('includes a rule written against a parent domain', () => {
    // It is affecting the page in front of the user, so it has to be switchable from here. `siteRules`
    // matches whole labels, which is what makes `example.com##…` cover `shop.example`… or rather not:
    // asserted directly so the boundary is on the record either way.
    expect(siteRules(userRules(), 'shop.example').map((rule) => rule.id)).toEqual(['r1', 'r2'])
    expect(siteRules(userRules(), 'www.example.com').map((rule) => rule.id)).toEqual(['r3'])
  })

  it('leaves out a rule that applies everywhere', () => {
    /*
      A rule with no host affects every site, and switching it off from a menu opened on one of them would
      change all of them with nothing on screen saying so.
    */
    const global = [
      { id: 'g1', text: '##.ad-slot', enabled: true, createdAt: 400, origin: 'manual' as const }
    ]
    expect(siteRules(global, 'shop.example')).toEqual([])
  })

  it('shows each rule as a checkbox, so disabling is a click rather than a deletion', () => {
    // Disable rather than delete is the operation for a page that broke: it keeps the line so the list can
    // still be read, which is why `enabled` is stored rather than implied by presence.
    const [first, second] = rulesSubmenu()
    expect(first?.type).toBe('checkbox')
    expect(first?.checked).toBe(true)
    expect(second?.checked, 'a disabled rule is shown as unchecked').toBe(false)
  })

  it('toggles the rule it was clicked on', () => {
    const onSetRuleEnabled = vi.fn()
    click(rulesSubmenu(blocker({ onSetRuleEnabled })), 'shop.example##.banner-ad')
    expect(onSetRuleEnabled).toHaveBeenCalledWith('r1', false)

    const again = vi.fn()
    click(rulesSubmenu(blocker({ onSetRuleEnabled: again })), 'shop.example##.sponsored')
    expect(again, 'a disabled rule cannot be switched back on').toHaveBeenCalledWith('r2', true)
  })

  it("deletes this site's rules and no others", () => {
    const onRemoveRules = vi.fn()
    click(rulesSubmenu(blocker({ onRemoveRules })), 'Delete my rules for this site (2)')
    expect(onRemoveRules).toHaveBeenCalledWith(['r1', 'r2'])
  })

  it('offers the settings page whether or not there are rules', () => {
    const onOpenSettings = vi.fn()
    click(rulesSubmenu(blocker({ onOpenSettings })), 'Manage in settings…')
    expect(onOpenSettings).toHaveBeenCalledTimes(1)

    const empty = vi.fn()
    const none = rulesSubmenu(blocker({ userRules: [], onOpenSettings: empty }))
    expect(labels(none)).toContain('No rules of your own yet')
    click(none, 'Manage in settings…')
    expect(empty).toHaveBeenCalledTimes(1)
  })

  it('counts only the rules it lists', () => {
    // "My rules (3)" beside a list of two would be the menu contradicting itself in one glance.
    const entry = blockerMenuTemplate(blocker()).find((item) =>
      typeof item.label === 'string' ? item.label.startsWith('My rules') : false
    )
    expect(entry?.label).toBe('My rules (2)')
  })

  it('elides a long rule in the middle, where the ends are what identify it', () => {
    /*
      A rule is `host##selector`, and both ends carry the identity. Cutting the tail off
      `www.example.com##div.wrapper > div.container > .ad-slot` leaves every rule on a site looking the
      same, which is worse than an ellipsis in the middle of one.
    */
    const long = `shop.example##${'div.wrapper > '.repeat(6)}.ad`
    const label = ruleMenuLabel(long)
    expect(label.length).toBeLessThan(long.length)
    expect(label.startsWith('shop.example##')).toBe(true)
    expect(label.endsWith('.ad')).toBe(true)
    expect(label).toContain('…')
  })

  it('leaves a short rule exactly as written', () => {
    expect(ruleMenuLabel('shop.example##.ad')).toBe('shop.example##.ad')
  })
})

describe("the user's own rules, in a private window", () => {
  /**
   * A private window's rules reach its pages only as a stylesheet added to each view, and the rules from the
   * normal profile reach every window through the engine's one global slot. So a private window can switch
   * a stored rule *on* and has no way to switch one off or take one away. The menu used to offer both, and
   * then showed a stored rule unchecked while it went on hiding its element.
   *
   * The fixture is the ordinary one — two stored rules for this site, one on and one off — with the
   * session's own rule added, and the capability answered the way the session editor answers it.
   */
  const session: UserRule = {
    id: 'session-1',
    text: 'shop.example##.promo',
    enabled: true,
    createdAt: 400,
    origin: 'picker'
  }
  const stored = new Set(['r1', 'r2', 'r3'])
  const byId = new Map([...userRules(), session].map((rule) => [rule.id, rule]))

  function privateBlocker(overrides: Partial<BlockerMenuDeps> = {}): BlockerMenuDeps {
    return blocker({
      userRules: [...userRules(), session],
      // On for anything this window owns or may switch on; never off for a stored rule it did not.
      canSetRuleEnabled: (id, enabled) =>
        !stored.has(id) || (enabled && byId.get(id)?.enabled === false),
      canRemoveRule: (id) => !stored.has(id),
      ...overrides
    })
  }

  const note =
    "Rules from your normal profile can't be switched off or deleted in a private window."

  it('shows a stored rule that is on without a way to switch it off', () => {
    const onSetRuleEnabled = vi.fn()
    const item = rulesSubmenu(privateBlocker({ onSetRuleEnabled })).find(
      (entry) => entry.label === 'shop.example##.banner-ad'
    )
    expect(item?.checked).toBe(true)
    expect(item?.enabled).toBe(false)
  })

  it("still switches on a stored rule that is off, and the session's own either way", () => {
    const onSetRuleEnabled = vi.fn()
    const items = rulesSubmenu(privateBlocker({ onSetRuleEnabled }))
    click(items, 'shop.example##.sponsored')
    expect(onSetRuleEnabled).toHaveBeenCalledWith('r2', true)
    click(items, 'shop.example##.promo')
    expect(onSetRuleEnabled).toHaveBeenCalledWith('session-1', false)
  })

  it("deletes only the session's own rules for the site", () => {
    const onRemoveRules = vi.fn()
    click(rulesSubmenu(privateBlocker({ onRemoveRules })), 'Delete my rules for this site (1)')
    expect(onRemoveRules).toHaveBeenCalledWith(['session-1'])
  })

  it("offers no deletion when every rule listed is the normal profile's", () => {
    const items = labels(rulesSubmenu(privateBlocker({ userRules: userRules() })))
    expect(items.some((label) => label.startsWith('Delete my rules'))).toBe(false)
    expect(items).toContain('Manage in settings…')
  })

  it('says why, once, in the language of the menu', () => {
    expect(labels(rulesSubmenu(privateBlocker())).filter((label) => label === note)).toHaveLength(1)
    const noteItem = rulesSubmenu(privateBlocker()).find((entry) => entry.label === note)
    expect(noteItem?.enabled).toBe(false)
    // Found by position rather than by its English label, which is what `rulesSubmenu` goes by.
    const german = blockerMenuTemplate(privateBlocker({ locale: 'de' })).find((item) =>
      Array.isArray(item.submenu)
    )?.submenu as MenuItemConstructorOptions[]
    expect(labels(german)).toContain(
      'Regeln aus deinem normalen Profil kannst du in einem privaten Fenster nicht ausschalten oder löschen.'
    )
  })

  it("says nothing of the kind in a normal window, or when only the session's rules are listed", () => {
    expect(labels(rulesSubmenu())).not.toContain(note)
    expect(labels(rulesSubmenu(privateBlocker({ userRules: [session] })))).not.toContain(note)
  })
})

/**
 * Both templates, in German, read from the core's own table.
 *
 * Their labels moved out of `shared/i18n/catalog.*` into `main/menu/menu-text.*` so that no renderer
 * downloads them (see `menu-text.ts`). Every other test here reads English, so without this a German table
 * that answered with the wrong entry — or a lookup that fell through to the catalogue and found nothing —
 * would go unnoticed in the language most of these menus are actually read in.
 */
describe('the context menus in German', () => {
  it('labels the page menu from both tables at once', () => {
    // `page.*` still comes from the catalogue; back, forward and reload come from the menu table.
    expect(
      labels(
        pageContextMenuTemplate(
          pageMenu({ locale: 'de', target: target({ selectionText: 'Hallo' }), canGoForward: true })
        )
      )
    ).toEqual([
      'Kopieren',
      'Nach „Hallo“ suchen',
      'Zurück',
      'Vorwärts',
      'Neu laden',
      'Element blockieren…',
      'Untersuchen'
    ])
  })

  it('labels the blocker menu and fills its counts', () => {
    const items = blockerMenuTemplate(blocker({ locale: 'de' }))
    expect(labels(items)).toEqual([
      '12 Anfragen auf dieser Seite blockiert',
      'Element blockieren…',
      'Meine Regeln (2)',
      'Filterlisten jetzt aktualisieren',
      'Auf dieser Seite blockieren',
      'Blockieren aktiv'
    ])
    expect(labels(blockerMenuTemplate(blocker({ locale: 'de', blockedOnPage: 0 })))[0]).toBe(
      'Auf dieser Seite nichts blockiert'
    )
  })

  it('labels the rules submenu, with and without rules for the site', () => {
    const submenu = (deps: BlockerMenuDeps): MenuItemConstructorOptions[] =>
      blockerMenuTemplate(deps).find((item) => Array.isArray(item.submenu))
        ?.submenu as MenuItemConstructorOptions[]

    const withRules = labels(submenu(blocker({ locale: 'de' })))
    expect(withRules.slice(-2)).toEqual([
      'Meine Regeln für diese Seite löschen (2)',
      'In den Einstellungen verwalten…'
    ])
    expect(labels(submenu(blocker({ locale: 'de', userRules: [] })))).toEqual([
      'Noch keine eigenen Regeln',
      'In den Einstellungen verwalten…'
    ])
  })
})
