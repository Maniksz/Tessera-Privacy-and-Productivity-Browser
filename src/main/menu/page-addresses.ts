import { classifyOmniboxInput } from '@shared/url/omnibox.js'

/**
 * Which addresses out of a page's content the right-click menu may have the core load: `http:` and
 * `https:`, and nothing else.
 *
 * A page cannot send its own tab to `file:`, and `navigation-policy.ts` keeps it off the internal pages —
 * but both judge a navigation the *page* starts, and a menu item is one the core starts. So a link or a
 * selection a page chose would otherwise open a local file, with that file's rights, or on Windows make
 * the machine sign in to `file://server/…`. The address bar is a different case: there the person typed it.
 *
 * An allowlist, because the next scheme nobody thought of has to land on the refused side.
 */
export function isWebAddress(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Selected text as input for `navigateFromInput`: unchanged where that leads to a web address or a
 * search, and marked as a search where it would open anything else.
 *
 * The leading `?` is the address bar's own "search for this", so what counts as an address is still
 * decided in one place. Asked of the *classified* address rather than of the text, because the parser
 * drops whitespace a look at the text would trip over.
 */
export function selectionAsInput(text: string): string {
  const intent = classifyOmniboxInput(text)
  return intent.kind === 'url' && !isWebAddress(intent.url) ? `?${text}` : text
}
