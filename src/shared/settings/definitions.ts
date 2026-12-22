import { z } from 'zod'
import { LAYOUT_IDS } from '../split/layout.js'
import { TILE_BAR_MODES } from '../split/tile-bar.js'
import { SETTINGS_SECTIONS } from './sections.js'
import type { SettingsApplies, SettingsSection } from './sections.js'

/**
 * THE single source of truth for every setting (spec 5).
 *
 * UI and core both read this table. There is no second naming scheme to drift
 * against, no mapping layer, no "core key" versus "UI key". A setting that is
 * not in this table does not exist: writing one fails loudly rather than being
 * dropped in silence.
 *
 * Each entry carries its own schema, its default, the settings section it
 * appears under, and how it takes effect. `applies: 'live'` is a promise to the
 * user that the switch works without a restart, and it is the default because
 * spec 5 requires it — anything needing a restart has to say so explicitly.
 */

// Sections and timing live in `sections.ts`, which has no heavy imports, so the
// settings UI can read them without pulling zod into the renderer bundle. Re-exported
// here as types only; a value re-export would defeat the split for anyone importing
// from this module.
export type { SettingsSection, SettingsApplies } from './sections.js'

export interface SettingDefinition<S extends z.ZodType = z.ZodType> {
  readonly schema: S
  readonly default: z.output<S>
  readonly section: SettingsSection
  readonly applies: SettingsApplies
}

/**
 * Ties a default to its own schema at the type level, so a default that the
 * schema would reject is a compile error rather than a startup crash.
 */
function def<S extends z.ZodType>(
  schema: S,
  defaultValue: z.output<S>,
  section: SettingsSection,
  applies: SettingsApplies = 'live'
): SettingDefinition<S> {
  return { schema, default: defaultValue, section, applies }
}

const percentage = z.number().int().min(30).max(300)

const EXIT_CATEGORIES = ['cookies', 'cache', 'storage', 'history', 'downloads'] as const

function isExitCategory(value: unknown): boolean {
  return (EXIT_CATEGORIES as readonly unknown[]).includes(value)
}

export const settingDefinitions = {
  // --- Darstellung -----------------------------------------------------------
  'appearance.theme': def(z.enum(['system', 'light', 'dark']), 'system', 'appearance'),
  'appearance.uiLanguage': def(z.enum(['system', 'de', 'en']), 'system', 'appearance'),
  'appearance.showBookmarksBar': def(z.boolean(), false, 'appearance'),
  /**
   * The zoom a pane shows at until somebody zooms it.
   *
   * Live (spec 5), and *which* panes it reaches is the part worth knowing. Since zoom became per
   * view (29.07.2026, reversing spec 1), a pane the user zoomed holds its own percentage and this
   * setting no longer touches it, while every pane still at "never zoomed" moves the moment this
   * changes — and Reset Zoom is what puts a pane back into that group. That is what the `null`
   * sentinel in `PaneZoom` buys: without it the choice would have been to stomp deliberate zooms
   * or to stop reaching open panes at all.
   */
  'appearance.defaultZoom': def(percentage, 100, 'appearance'),
  'appearance.tabBarPosition': def(z.enum(['top', 'bottom']), 'top', 'appearance'),

  // --- Suche ---------------------------------------------------------------
  // Privacy-friendly default (spec 8). No engine that profiles the query.
  'search.defaultEngine': def(
    z.enum(['duckduckgo', 'startpage', 'brave', 'mojeek', 'custom']),
    'duckduckgo',
    'search'
  ),
  'search.customEngineUrl': def(z.string(), '', 'search'),
  'search.suggestFromHistory': def(z.boolean(), true, 'search'),
  'search.suggestFromBookmarks': def(z.boolean(), true, 'search'),
  'search.suggestFromOpenTabs': def(z.boolean(), true, 'search'),
  // Off by default: remote suggestions send every keystroke to a third party.
  'search.remoteSuggestions': def(z.boolean(), false, 'search'),

  // --- Split View ----------------------------------------------------------
  'splitView.defaultLayout': def(z.enum(LAYOUT_IDS), '1x1', 'splitView'),
  'splitView.restoreLayoutOnStart': def(z.boolean(), true, 'splitView'),
  /**
   * A header strip above each tile's page with its favicon and title (U20). Off by default: the header
   * costs every tile 28 px of page, and the tile bar was built so that tiles spend no permanent space.
   */
  'splitView.showTileHeaders': def(z.boolean(), false, 'splitView'),
  /**
   * Keep the tiles matched to the tabs in them.
   *
   * An empty tile is given something to show — a tab that is already loaded but hidden if there
   * is one, a fresh start page if there is not — and a tile whose tab closed is taken away again.
   * One switch for all of it because it is one idea: a layout with empty panes is an instruction
   * rather than a browser, and a pane left behind by a closed tab is the same thing.
   *
   * Off means off, in every direction. A tile the user creates stays empty until they put
   * something in it, a tile whose tab they close stays empty and stays there, and no page moves
   * between tiles that they did not move themselves. That is what the switch is for: the
   * arrangement belongs to whoever turned it off. Clearing a pane, or emptying one, is then done
   * from inside the tile — the tile bar's Home and Close buttons exist for that.
   *
   * On by default. It is a setting rather than a rule because each start page opened for an empty
   * tile is a renderer process, which is real memory on a modest machine.
   */
  'splitView.adaptLayoutToTabs': def(z.boolean(), true, 'splitView'),
  /**
   * Website fullscreen inside a split layout stays within its own tile
   * (spec 2). `window` reverts to conventional browser behaviour for users who
   * want it.
   */
  'splitView.fullscreenScope': def(z.enum(['tile', 'window']), 'tile', 'splitView'),
  'splitView.onlyActiveTileAudible': def(z.boolean(), false, 'splitView'),
  'splitView.muteAllButActive': def(z.boolean(), false, 'splitView'),
  /**
   * Whether tiles are slowed while another window covers theirs. Off by default (spec 2).
   *
   * Tiles on screen are never slowed and tabs without a tile always are, whatever this says: Chromium
   * goes by what is shown. The key keeps its older, wider name so that no stored profile needs a
   * migration. `restart`, because it is a command-line switch (`runtime-flags.ts`).
   */
  'splitView.throttleInactiveTiles': def(z.boolean(), false, 'splitView', 'restart'),
  /**
   * When each tile shows its own navigation bar.
   *
   * `hover` reveals it as the pointer nears a tile's top edge; `keyboard` only on the shortcut, for somebody
   * who finds a bar appearing under the pointer distracting; `off` not at all. Default `hover`, because a
   * feature nobody discovers is a feature nobody uses — and the keyboard route exists in every mode but
   * `off`, so it is never pointer-only (spec 7).
   */
  'splitView.tileBarMode': def(z.enum(TILE_BAR_MODES), 'hover', 'splitView'),
  'splitView.autoplayInTiles': def(z.enum(['allow', 'block']), 'allow', 'splitView', 'new-tab'),

  // --- Datenschutz ---------------------------------------------------------
  'privacy.blockerEnabled': def(z.boolean(), true, 'privacy'),
  /**
   * The lists enabled on a fresh profile.
   *
   * EasyList and EasyPrivacy are the pair both uBlock Origin and AdGuard build on: adverts and
   * trackers, around a hundred thousand rules, very few false positives. Cookie Monster removes the
   * consent banners, and uBO's annoyances list defuses anti-adblock walls — the sites that detect a
   * blocker and refuse to show anything.
   *
   * The last two are the ones with a cost: they touch page layout rather than network requests, so a
   * false positive hides something the user wanted. They are on by default because being asked
   * about cookies on every site is a certainty and a hidden element is a possibility, and both are
   * one switch away in the settings.
   */
  'privacy.blockerLists': def(
    z.array(z.url()),
    [
      'https://easylist.to/easylist/easylist.txt',
      'https://easylist.to/easylist/easyprivacy.txt',
      'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt',
      'https://ublockorigin.github.io/uAssets/filters/annoyances-others.txt'
    ],
    'privacy'
  ),
  'privacy.cosmeticFiltering': def(z.boolean(), true, 'privacy'),
  /**
   * `##+js(…)` — the scriptlet half of a filter list.
   *
   * Its own switch rather than sharing `cosmeticFiltering`, because they are different powers. Cosmetic
   * filtering changes what a page *looks* like; a scriptlet runs code in the page before the page's own,
   * to defeat what its script decides — an anti-adblock wall reading `window.canRunAds`, an overlay set
   * on a timer, a redirect from a document-wide click handler. Nothing else in a filter list can touch
   * those, and 2 112 of the rules in the three default lists are of this kind.
   *
   * On by default, and the two things that bound the risk are worth stating: the list names a scriptlet
   * from a library this browser ships and passes it *string arguments*, so no list-supplied code is ever
   * executed; and the trusted-* family, whose entire purpose is to inject list-author values into a page,
   * is deliberately not implemented. See `shared/filters/scriptlets.ts`.
   */
  'privacy.scriptletInjection': def(z.boolean(), true, 'privacy'),
  /**
   * Sites the blocker is switched off for, one host per line.
   *
   * The switch that makes the global one safe. `blocker-menu-items.ts` argues that a blocker with no
   * visible off switch for the current site is a blocker people uninstall — and the only off switch
   * there was is the global one, so the way to read a page this breaks was to stop blocking everywhere
   * and remember to turn it back on. Nobody remembers.
   *
   * A list rather than a flag on the tab: a flag is lost on navigation, on session restore and on
   * opening the same site in a second tile, which is three ways for the page to break again with the
   * switch still apparently on. A setting is also auditable — the entries the menu adds are visible and
   * editable here, rather than only accumulating out of sight.
   *
   * What "off" covers is deliberately narrow and is argued in `shared/filters/site-exemption.ts`: the
   * filter lists and cosmetic filtering, and nothing else. HTTPS-only, cookie blocking, referrer
   * trimming and fingerprint masking stay on, because "this page is broken" is not a reason to drop
   * measures the user cannot see.
   */
  'privacy.blockerOffForSites': def(z.array(z.string()), [], 'privacy'),
  /**
   * New tabs and windows a page opened without the user doing anything.
   *
   * Every `window.open` and `target=_blank` used to become a tab unconditionally, so a popup on a timer
   * or on page load was indistinguishable from one the user asked for. The test is a real input event
   * seen by the *core* — a page calling `element.click()` cannot produce one — so a popup the user opened
   * is always allowed whatever this is set to. See `main/browser/automatic-navigation.ts`.
   *
   * `ask` by default: a blocked popup that mattered is a login window or a payment flow that silently did
   * not appear, and there is no way for the user to find out why.
   */
  'privacy.pageOpenedTabs': def(z.enum(['allow', 'ask', 'block']), 'ask', 'privacy'),
  /**
   * A page sending the tab somewhere else on its own — the JavaScript half of a redirect.
   *
   * Scoped to navigation that **leaves the site**, and that is a deliberate narrowing rather than an
   * oversight: a site sending `/` to `/home`, or replacing the address after an asynchronous sign-in
   * check, is ordinary and constant, and prompting for it would produce dialogues on sites that are
   * behaving perfectly. Subframes are not gated either — a cross-site iframe navigating itself is what an
   * embed is, and it cannot take the tab anywhere.
   *
   * What this does not catch is stated in `automatic-navigation.ts` and is worth knowing before trusting
   * it: an advertising redirect fired from a click handler on the whole document *does* have a gesture
   * behind it and is allowed here. `privacy.scriptletInjection` is what answers that one.
   */
  'privacy.pageInitiatedRedirects': def(z.enum(['allow', 'ask', 'block']), 'ask', 'privacy'),
  'privacy.blockRedirectTrackers': def(z.boolean(), true, 'privacy'),
  'privacy.stripTrackingParameters': def(z.boolean(), true, 'privacy'),
  'privacy.blockTelemetryDomains': def(z.boolean(), true, 'privacy'),
  'privacy.httpsOnlyMode': def(z.boolean(), true, 'privacy'),
  'privacy.blockThirdPartyCookies': def(z.boolean(), true, 'privacy'),
  'privacy.referrerPolicy': def(
    z.enum(['origin-only', 'strict', 'default']),
    'origin-only',
    'privacy'
  ),
  'privacy.sendDoNotTrack': def(z.boolean(), true, 'privacy'),
  'privacy.sendGlobalPrivacyControl': def(z.boolean(), true, 'privacy'),
  'privacy.partitionStatePerSite': def(z.boolean(), true, 'privacy', 'restart'),
  /**
   * Cloud-based lookup would hand every visited address to a third party, so
   * the local blocklist is the default and the trade-off is stated in the UI
   * rather than hidden (spec 4).
   */
  'privacy.malwareProtection': def(z.enum(['local-list', 'off']), 'local-list', 'privacy'),

  // --- Fingerprinting ------------------------------------------------------
  // Masking must be consistent, never random: contradictory values make a user
  // *more* identifiable, which is worse than no measure at all (spec 4).
  'fingerprint.mode': def(z.enum(['uniform', 'off']), 'uniform', 'privacy', 'new-tab'),
  'fingerprint.normalizeUserAgent': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.normalizeClientHints': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.normalizeAcceptLanguage': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.maskCanvas': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.maskWebgl': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.maskAudio': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.limitFonts': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.normalizeScreen': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.blockDeviceApis': def(z.boolean(), true, 'privacy', 'new-tab'),
  'fingerprint.spoofTimezone': def(z.string(), '', 'privacy', 'new-tab'),
  'fingerprint.spoofLocale': def(z.string(), '', 'privacy', 'new-tab'),

  // --- Passwörter ----------------------------------------------------------
  /**
   * Whether autofill runs at all.
   *
   * The whole feature behind one switch, deliberately: no suggestion list, no fill, and no offer to
   * save. Three switches would have been the other design and it splits a decision nobody makes in
   * parts — somebody who does not want this browser touching login forms does not want two thirds of
   * it either, and the two they left on would be the ones they had to reason about.
   *
   * It has never been switchable, and that is what makes it worth a key rather than a preference: a
   * feature that reads a form on every page and can put a secret into one is not a feature a browser
   * should offer no way out of. The vault is untouched by this — the passwords stay stored and the
   * page still shows them; what stops is the browser acting on them by itself.
   */
  'passwords.autofill': def(z.boolean(), true, 'passwords'),
  /**
   * How long the vault stays unlocked with nobody using it.
   *
   * Minutes rather than milliseconds, because it is a number a person types. Fifteen is what the
   * constant in `shared/passwords/vault.ts` has always been, and the two are held together by a test
   * rather than by an import: that module is the vault's own fallback for a build with no settings
   * at all, and reading it here would make the default of a *setting* depend on a default meant for
   * the absence of one.
   *
   * No "never". A vault with no master password is already never idle-locked — there is no key to
   * drop — so the person who wants no locking has that already and it costs them nothing they were
   * relying on. Offering "never" *with* a master password would keep the key in memory for the life
   * of the process, which is the one thing the timeout exists to prevent, in exchange for saving a
   * password somebody chose to set.
   *
   * Four hours at the top: long enough to cover a working day's worth of interruptions, short
   * enough that a laptop left in a café does not sit unlocked overnight.
   */
  'passwords.lockAfterMinutes': def(z.number().int().min(1).max(240), 15, 'passwords'),

  // --- Berechtigungen ------------------------------------------------------
  // Everything denied until the user says otherwise (spec 4). Chromium's
  // default is to auto-approve, so these are load-bearing.
  'permissions.geolocation': def(z.enum(['ask', 'allow', 'deny']), 'deny', 'permissions'),
  'permissions.camera': def(z.enum(['ask', 'allow', 'deny']), 'deny', 'permissions'),
  'permissions.microphone': def(z.enum(['ask', 'allow', 'deny']), 'deny', 'permissions'),
  'permissions.notifications': def(z.enum(['ask', 'allow', 'deny']), 'deny', 'permissions'),
  'permissions.clipboard': def(z.enum(['ask', 'allow', 'deny']), 'deny', 'permissions'),
  'permissions.displayCapture': def(z.enum(['ask', 'allow', 'deny']), 'deny', 'permissions'),
  'permissions.persistentStorage': def(z.enum(['ask', 'allow', 'deny']), 'deny', 'permissions'),
  'permissions.midi': def(z.enum(['ask', 'allow', 'deny']), 'deny', 'permissions'),

  // --- Netzwerk ------------------------------------------------------------
  /**
   * Live on every session, the updater's and the main process's own requests (U13, R20). The rule is
   * `@shared/network/proxy-rules.ts`'s; `main/session/proxy.ts` applies it. "manual" is refused while
   * the address below is not usable (`proxyModeConflict`), and an address that stops being usable is
   * not applied: the last valid rule stays.
   */
  'network.proxyMode': def(z.enum(['direct', 'system', 'manual']), 'direct', 'network'),
  'network.proxyUrl': def(z.string(), '', 'network'),
  /**
   * No request leaves by a direct way while a proxy is in use (KTD8): a manual rule without
   * `direct://`, and in system mode the pipeline's `kill-switch` stage. Nothing to do in direct mode,
   * and an operating-system VPN is not detected.
   */
  'network.killSwitch': def(z.boolean(), true, 'network'),
  'network.secureDnsMode': def(z.enum(['secure', 'automatic', 'off']), 'secure', 'network'),
  'network.secureDnsServers': def(
    z.array(z.string()),
    ['https://dns.quad9.net/dns-query', 'https://base.dns.mullvad.net/dns-query'],
    'network'
  ),
  /** Closes the local-IP leak that survives an active VPN (spec 4). */
  'network.webrtcIpPolicy': def(
    z.enum(['default', 'default_public_interface_only', 'disable_non_proxied_udp']),
    'disable_non_proxied_udp',
    'network'
  ),

  // --- Downloads -----------------------------------------------------------
  'downloads.directory': def(z.string(), '', 'downloads'),
  'downloads.askForEachFile': def(z.boolean(), false, 'downloads'),

  // --- Sitzung -------------------------------------------------------------
  'session.startupBehaviour': def(
    z.enum(['speed-dial', 'blank', 'restore', 'custom-url']),
    'speed-dial',
    'session'
  ),
  'session.customStartupUrl': def(z.string(), '', 'session'),
  /** Honoured for real, not just stored (spec 3). */
  'session.restoreOnStart': def(z.boolean(), false, 'session'),
  'session.restoreAfterCrash': def(z.boolean(), true, 'session'),

  // --- Daten löschen -------------------------------------------------------
  'clearData.onExit': def(z.boolean(), false, 'clearData'),
  /**
   * What clearing on exit reaches; the rows of the data inventory exit can choose (KTD7).
   *
   * A name this build does not know is dropped before the members are checked, not refused with the
   * list. `formData` was a member with nothing behind it and left (R19); a profile that chose it
   * still has it in its file, and refusing the whole list would load the default — clearing cookies,
   * cache and storage for somebody who chose only their history.
   */
  'clearData.onExitCategories': def(
    z.preprocess(
      (value) => (Array.isArray(value) ? value.filter(isExitCategory) : value),
      z.array(z.enum(EXIT_CATEGORIES))
    ),
    ['cookies', 'cache', 'storage'],
    'clearData'
  ),

  // --- Erweitert -----------------------------------------------------------
  'advanced.hardwareAcceleration': def(z.boolean(), true, 'advanced', 'restart'),
  'advanced.spellcheck': def(z.boolean(), true, 'advanced'),
  'advanced.spellcheckLanguages': def(z.array(z.string()), ['de-DE', 'en-US'], 'advanced'),
  'advanced.unloadInactiveTabs': def(z.boolean(), true, 'advanced'),
  'advanced.unloadAfterMinutes': def(z.number().int().min(1).max(1440), 30, 'advanced'),
  'advanced.customShortcuts': def(z.record(z.string(), z.string()), {}, 'advanced'),

  // --- Updates -------------------------------------------------------------
  /**
   * Whether the browser looks for a new version by itself, and the fact that looking means asking
   * GitHub.
   *
   * **GitHub is named in the key, because the key is what the user reads.** The settings screen
   * renders each label from the key itself, so `checkAutomaticallyOnGithub` puts the third party in
   * the sentence beside the switch rather than in a document nobody opens. The privacy cost is
   * spelled out in the `publish:` block of `electron-builder.yml`: on every check GitHub sees an IP
   * address and, in aggregate, how many people run this browser.
   *
   * On by default, and that is a deliberate exception to this project's "ask first" instinct. An
   * out-of-date browser is a security problem — the whole reason a browser updates at all is that
   * its rendering engine is the most attacked surface on the machine — and a check is *only* a check:
   * `UpdateService` downloads nothing and installs nothing without the user agreeing to each step.
   * So the default is on and the switch is real.
   *
   * This replaces `advanced.autoUpdate`, which was read by nothing at all. The rename is not
   * cosmetic: that name promised automatic updating, which is the opposite of what was decided —
   * nothing is downloaded or installed without approval — and a setting whose name contradicts the
   * behaviour is worse than a missing one.
   */
  'updates.checkAutomaticallyOnGithub': def(z.boolean(), true, 'advanced'),
  /**
   * Which releases the user is told about.
   *
   * The values are spelled out here rather than imported from `main/updates/version.ts`, because
   * shared code may not depend on the core; `UpdateService` assigns this to an `UpdateChannel`, so
   * the compiler catches the two drifting apart.
   *
   * **Default `alpha`, and this is the one default here that will need revisiting.** Every version
   * this project has ever published is a prerelease — `electron-builder.yml` says
   * `releaseType: prerelease` and the release script is called `release:alpha` — and GitHub's "latest
   * release" excludes prereleases. A default of `stable` would therefore mean the update check finds
   * nothing for everybody who has it, for as long as that stays true: a feature that is wired up,
   * tested, and silently useless. What flips it: the first release without a prerelease component.
   * At that point this default becomes `stable`; profiles that chose `alpha` keep it, which is
   * correct, because they chose it.
   */
  'updates.channel': def(z.enum(['stable', 'alpha']), 'alpha', 'advanced')
} satisfies Record<string, SettingDefinition>

export type SettingsKey = keyof typeof settingDefinitions

export type SettingValue<K extends SettingsKey> = z.output<(typeof settingDefinitions)[K]['schema']>

export type SettingsSnapshot = {
  readonly [K in SettingsKey]: SettingValue<K>
}

export const SETTINGS_KEYS = Object.keys(settingDefinitions) as SettingsKey[]

/**
 * Which settings a restore takes over only after the person confirms each one (R38, KTD18).
 *
 * A flag for every setting, and the type makes it one: a key added above without a line here is a
 * compile error, and `architecture.test.ts` holds the same from the other side. It has to be decided
 * per setting because the cost of getting one wrong is not symmetric. A backup somebody else prepared
 * — or one restored from a machine that was compromised — can carry a proxy that reads every request,
 * a search engine that logs every query, a blocker switched off, a download folder somewhere shared,
 * an update channel nobody chose. `true` means the value decides where traffic goes, what protects the
 * user, or where their data ends up; a restore keeps the current value unless it is ticked.
 *
 * Here rather than in `SettingDefinition`, so the eighty `def(...)` calls above stay as they read and
 * the flag for every key can be seen at once.
 */
export const SECURITY_RELEVANT_SETTINGS: Readonly<Record<SettingsKey, boolean>> = {
  'appearance.theme': false,
  'appearance.uiLanguage': false,
  'appearance.showBookmarksBar': false,
  'appearance.defaultZoom': false,
  'appearance.tabBarPosition': false,

  'search.defaultEngine': true,
  'search.customEngineUrl': true,
  'search.suggestFromHistory': false,
  'search.suggestFromBookmarks': false,
  'search.suggestFromOpenTabs': false,
  'search.remoteSuggestions': true,

  'splitView.defaultLayout': false,
  'splitView.restoreLayoutOnStart': false,
  'splitView.showTileHeaders': false,
  'splitView.adaptLayoutToTabs': false,
  'splitView.fullscreenScope': false,
  'splitView.onlyActiveTileAudible': false,
  'splitView.muteAllButActive': false,
  'splitView.throttleInactiveTiles': false,
  'splitView.tileBarMode': false,
  'splitView.autoplayInTiles': false,

  'privacy.blockerEnabled': true,
  'privacy.blockerLists': true,
  'privacy.cosmeticFiltering': true,
  'privacy.scriptletInjection': true,
  'privacy.blockerOffForSites': true,
  'privacy.pageOpenedTabs': true,
  'privacy.pageInitiatedRedirects': true,
  'privacy.blockRedirectTrackers': true,
  'privacy.stripTrackingParameters': true,
  'privacy.blockTelemetryDomains': true,
  'privacy.httpsOnlyMode': true,
  'privacy.blockThirdPartyCookies': true,
  'privacy.referrerPolicy': true,
  'privacy.sendDoNotTrack': true,
  'privacy.sendGlobalPrivacyControl': true,
  'privacy.partitionStatePerSite': true,
  'privacy.malwareProtection': true,

  'fingerprint.mode': true,
  'fingerprint.normalizeUserAgent': true,
  'fingerprint.normalizeClientHints': true,
  'fingerprint.normalizeAcceptLanguage': true,
  'fingerprint.maskCanvas': true,
  'fingerprint.maskWebgl': true,
  'fingerprint.maskAudio': true,
  'fingerprint.limitFonts': true,
  'fingerprint.normalizeScreen': true,
  'fingerprint.blockDeviceApis': true,
  'fingerprint.spoofTimezone': true,
  'fingerprint.spoofLocale': true,

  'passwords.autofill': true,
  'passwords.lockAfterMinutes': true,

  'permissions.geolocation': true,
  'permissions.camera': true,
  'permissions.microphone': true,
  'permissions.notifications': true,
  'permissions.clipboard': true,
  'permissions.displayCapture': true,
  'permissions.persistentStorage': true,
  'permissions.midi': true,

  'network.proxyMode': true,
  'network.proxyUrl': true,
  'network.killSwitch': true,
  'network.secureDnsMode': true,
  'network.secureDnsServers': true,
  'network.webrtcIpPolicy': true,

  'downloads.directory': true,
  'downloads.askForEachFile': false,

  'session.startupBehaviour': true,
  'session.customStartupUrl': true,
  'session.restoreOnStart': false,
  'session.restoreAfterCrash': false,

  'clearData.onExit': true,
  'clearData.onExitCategories': true,

  'advanced.hardwareAcceleration': false,
  'advanced.spellcheck': false,
  'advanced.spellcheckLanguages': false,
  'advanced.unloadInactiveTabs': false,
  'advanced.unloadAfterMinutes': false,
  'advanced.customShortcuts': false,

  'updates.checkAutomaticallyOnGithub': true,
  'updates.channel': true
}

export function isSecurityRelevant(key: SettingsKey): boolean {
  return SECURITY_RELEVANT_SETTINGS[key]
}

export function isSettingsKey(value: unknown): value is SettingsKey {
  return typeof value === 'string' && Object.hasOwn(settingDefinitions, value)
}

/**
 * Whole-snapshot schema. Strict on purpose: an unknown key is an error, which
 * is what turns a typo into a visible failure instead of a switch that flips
 * and does nothing (spec 5).
 */
export const settingsSnapshotSchema = z.strictObject(
  Object.fromEntries(
    Object.entries(settingDefinitions).map(([key, definition]) => [key, definition.schema])
  ) as { [K in SettingsKey]: (typeof settingDefinitions)[K]['schema'] }
)

export function defaultSettings(): SettingsSnapshot {
  return Object.fromEntries(
    Object.entries(settingDefinitions).map(([key, definition]) => [key, definition.default])
  ) as unknown as SettingsSnapshot
}

export function sectionOf(key: SettingsKey): SettingsSection {
  return settingDefinitions[key].section
}

export function appliesOf(key: SettingsKey): SettingsApplies {
  return settingDefinitions[key].applies
}

/** Keys grouped by section, for rendering the settings pages. */
export function keysBySection(): Readonly<Record<SettingsSection, readonly SettingsKey[]>> {
  const grouped = Object.fromEntries(
    SETTINGS_SECTIONS.map((s) => [s, [] as SettingsKey[]])
  ) as Record<SettingsSection, SettingsKey[]>
  for (const key of SETTINGS_KEYS) grouped[sectionOf(key)].push(key)
  return grouped
}
