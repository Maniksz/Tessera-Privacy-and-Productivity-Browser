/**
 * Which document a request belongs to, read from Electron's `details`.
 *
 * Two answers, because "the document" means two things and mixing them up is what let a tracker's own
 * iframe count as first-party:
 *
 *   - `topPageOf`: the page in the tab. Third-party cookies and the per-site blocker exemption go by it.
 *   - `documentUrlOf`: the frame that asked. Filter lists go by it (`$domain=`, `$third-party`), and so
 *     does the media registry.
 *
 * Both read a live object owned by the renderer. A frame that has navigated or closed throws on every
 * property, inside a listener every request passes through — so both answer `null` instead, and neither
 * guesses: an unknown page is not the frame's own address.
 */

/** The part of Electron's `WebFrameMain` read here, so a test needs no Electron to stand in for it. */
export interface PageFrame {
  readonly url: string
  readonly origin: string
}

export interface RequestOrigin {
  readonly frame?: (PageFrame & { readonly top: PageFrame | null }) | null
}

/** The address of the page in the tab this request was made for, or `null` when it cannot be told. */
export function topPageOf(details: RequestOrigin): string | null {
  return whileAlive(() => {
    const top = details.frame?.top ?? null
    if (top === null) return null
    // A popup opened empty has no address and acts as the page that opened it, which `origin` names.
    return top.url === '' || top.url === 'about:blank' ? top.origin : top.url
  })
}

/** The address of the frame that made this request, or `null` when it cannot be told. */
export function documentUrlOf(details: RequestOrigin): string | null {
  return whileAlive(() => details.frame?.url ?? null)
}

function whileAlive(read: () => string | null): string | null {
  try {
    return read()
  } catch {
    return null
  }
}
