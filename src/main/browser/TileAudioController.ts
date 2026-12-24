import type { SplitController } from './SplitController.js'

/**
 * Which tabs are allowed to make sound.
 *
 * A mute belongs to the tab. It used to be kept per tile, which left a tab without one impossible to mute and
 * handed the silence of a muted tab on to whichever tab took its tile next. The flag on the tile is still
 * written, because it is what a tiled view records when it is put away (KTD11), but it follows the tab in it.
 *
 * Extracted from `BrowserWindowController` because it is genuinely one idea — "only the tile you are looking at
 * makes sound, unless you said otherwise" — and because inside a window it could not be tested at all. The rule
 * has three inputs that interact: a tile the user muted by hand, a setting that mutes everything but the active
 * tile, and a second setting that does very nearly the same thing. Getting the interaction wrong produces a
 * browser that is silent when it should not be, which people report as "the audio button is broken".
 *
 * The seam is deliberately thin: `SplitController` already answers *whether* a tile should be muted, per tile.
 * What was in the window was the loop over the tiles, the settings read, and the resolution of a tile to the
 * `Tab` object that can actually be muted — and the third of those is the only part that needs a window.
 */

export interface TileAudioHost {
  split: SplitController
  /** Whether only the active tile may be audible. */
  onlyActiveAudible(): boolean
  /** The second, near-identical setting; both are honoured because both exist in the settings screen. */
  muteAllButActive(): boolean
  /** Silences a tab's page or lets it be heard. Nothing happens for a tab that has gone. */
  setTabMuted(tabId: string, muted: boolean): void
  /** Whether the tab's page is silent right now, for whichever reason. */
  isTabMuted(tabId: string): boolean
}

export class TileAudioController {
  private readonly host: TileAudioHost
  /** The tabs the user silenced. The settings' silence is worked out on every `apply` and is not in here. */
  readonly #mutedByUser = new Set<string>()

  constructor(host: TileAudioHost) {
    this.host = host
  }

  /**
   * Brings every tile's mute state in line with the policy.
   *
   * Applied to *all* tiles on every change rather than only to the one that changed, and that is not
   * inefficiency: switching the active tile changes the answer for the tile being left as well as for the one
   * being entered, and a version that touched only one of them would leave sound coming from a tile nobody is
   * looking at. There are at most four.
   *
   * A tab with no tile keeps what it has. One the settings silenced would otherwise start playing the moment
   * its tiled view is put away.
   */
  apply(): void {
    const onlyActive = this.host.onlyActiveAudible()
    const muteAllButActive = this.host.muteAllButActive()

    const { split } = this.host
    for (let index = 0; index < split.tileCount; index++) {
      const tabId = split.tabIdAt(index)
      split.setTileMuted(index, tabId !== null && this.#mutedByUser.has(tabId))
      if (tabId !== null) {
        this.host.setTabMuted(tabId, split.shouldTileBeMuted(index, onlyActive, muteAllButActive))
      }
    }
  }

  /**
   * Records a mute the user asked for, then re-applies the policy. Any tab, on screen or not.
   *
   * Both halves, in that order. Writing the flag without re-applying would leave the view unmuted until the next
   * unrelated change; re-applying without writing it would unmute the tile again immediately, because the policy
   * is computed from the flag.
   */
  setMutedByUser(tabId: string, muted: boolean): void {
    if (muted) this.#mutedByUser.add(tabId)
    else this.#mutedByUser.delete(tabId)
    if (this.host.split.tileOfTab(tabId) === null) this.host.setTabMuted(tabId, muted)
    else this.apply()
  }

  /**
   * Takes the tiles' own flags over for the tabs in them, for a tiled view that has just put its recorded
   * sounds back. After a restart the record is the only place that still knows which of its tabs were muted.
   */
  adoptTiles(): void {
    const { split } = this.host
    for (let index = 0; index < split.tileCount; index++) {
      const tabId = split.tabIdAt(index)
      if (tabId === null) continue
      if (split.tileAudio(index).muted) this.#mutedByUser.add(tabId)
      else this.#mutedByUser.delete(tabId)
    }
    this.apply()
  }

  /** What the tab's own menu offers to undo: a mute by hand, or one a setting left behind. */
  isMuted(tabId: string): boolean {
    return this.#mutedByUser.has(tabId) || this.host.isTabMuted(tabId)
  }
}
