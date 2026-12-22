import { windowCloseForgetsArrangements } from '@shared/arrangements/screen.js'

/** A window as the rule reads it. `BrowserWindowController` satisfies it. */
interface ClosingWindow {
  readonly privateMode: boolean
}

/**
 * What becomes of a closed window's tab groups and tiled views, which its close held (`Holdable`).
 *
 * The rule is `windowCloseForgetsArrangements`, the one `forgetWindow` keeps for the session slot:
 *
 *   - **Another ordinary window stays open.** The user got rid of this one, so its tabs leave both books.
 *   - **It was the last, or the browser is quitting.** Both stay as they were for the next start.
 *
 * The second answer can turn out to be the first. On macOS the browser outlives its last window, and a new one
 * opened then takes the closed window's place in the session (`recordWindow` drops the closed slot). What was
 * kept is for tabs that will not come back, so it goes at that moment. Left alone it would stay in the strip's
 * data for the rest of the run and count towards the limit on groups with every window closed and reopened.
 *
 * Its own file because `WindowRegistry` needs a browser process and this does not.
 */
export class LastWindowBooks {
  #forgetLast: (() => void) | null = null

  /** `forget` takes the window's tabs out of both books. `stillOpen` no longer names the window. */
  closed(
    window: ClosingWindow,
    stillOpen: readonly ClosingWindow[],
    shuttingDown: boolean,
    forget: () => void
  ): void {
    if (windowCloseForgetsArrangements(window, stillOpen, shuttingDown)) forget()
    // A private window's books were never the file; nothing opens any more once a quit has begun.
    else if (!window.privateMode && !shuttingDown) this.#forgetLast = forget
  }

  /** A window is about to open. A private one takes nobody's place. */
  opening(privateMode: boolean): void {
    if (privateMode) return
    const forget = this.#forgetLast
    this.#forgetLast = null
    forget?.()
  }
}
