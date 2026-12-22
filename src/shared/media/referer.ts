/**
 * The `Referer` a download may send, from the one the page sent (media plan R6, R9).
 *
 * Many media servers answer only a request that names the page the player sits on, so a second
 * retrieval without it is a 403 for a video that is playing in the tab.
 *
 * `observed` is what the page itself sent to the target's origin, which already carries the page's
 * own referrer policy: a page that sends none leaves nothing to repeat. It is then cut to what
 * `strict-origin-when-cross-origin` allows for this target. That is the policy Electron's fetch
 * declares for the request, and Chromium cancels a request whose referrer says more than its policy.
 */
export function refererFor(observed: string, target: string): string | null {
  let from: URL
  let to: URL
  try {
    from = new URL(observed)
    to = new URL(target)
  } catch {
    return null
  }
  if (from.protocol !== 'https:' && from.protocol !== 'http:') return null
  if (from.protocol === 'https:' && to.protocol !== 'https:') return null
  if (from.origin !== to.origin) return `${from.origin}/`
  from.hash = ''
  from.username = ''
  from.password = ''
  return from.href
}
