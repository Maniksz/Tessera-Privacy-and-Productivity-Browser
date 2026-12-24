import { describe, expect, it } from 'vitest'
import { SplitController } from '@main/browser/SplitController.js'
import { TileAudioController } from '@main/browser/TileAudioController.js'

/**
 * Whose silence a mute is: the tab's.
 *
 * It used to be the tile's. A tab with no tile could not be muted at all, and one that was muted passed its
 * silence on to whichever tab took its place in the window.
 */

function harness(options: { layout?: '1x1' | '1x2'; onlyActive?: boolean } = {}): {
  split: SplitController
  audio: TileAudioController
  silent: (tabId: string) => boolean
} {
  const split = new SplitController({ layout: options.layout ?? '1x1' })
  const muted = new Map<string, boolean>()
  const audio = new TileAudioController({
    split,
    onlyActiveAudible: () => options.onlyActive ?? false,
    muteAllButActive: () => false,
    setTabMuted: (tabId, value) => muted.set(tabId, value),
    isTabMuted: (tabId) => muted.get(tabId) === true
  })
  return { split, audio, silent: (tabId) => muted.get(tabId) === true }
}

describe('muting a tab', () => {
  it('works for a tab no tile holds', () => {
    const { split, audio, silent } = harness()
    split.assignTab('front', 0)
    audio.setMutedByUser('back', true)
    expect(silent('back')).toBe(true)
    expect(silent('front')).toBe(false)
    expect(audio.isMuted('back')).toBe(true)

    audio.setMutedByUser('back', false)
    expect(silent('back')).toBe(false)
    expect(audio.isMuted('back')).toBe(false)
  })

  it('stays with the tab when another one takes its place, and is still there when it returns', () => {
    const { split, audio, silent } = harness()
    split.assignTab('a', 0)
    audio.setMutedByUser('a', true)

    split.assignTab('a', null)
    split.assignTab('b', 0)
    audio.apply()
    expect(silent('b')).toBe(false)
    expect(silent('a')).toBe(true)
    expect(split.tileAudio(0).muted).toBe(false)

    split.assignTab('b', null)
    split.assignTab('a', 0)
    audio.apply()
    expect(silent('a')).toBe(true)
    // The tile says so too: it is what a tiled view writes down when it is put away.
    expect(split.tileAudio(0).muted).toBe(true)
  })

  it('outlasts "only the active tile": a tab muted by hand is silent in the active tile too', () => {
    const { split, audio, silent } = harness({ layout: '1x2', onlyActive: true })
    split.assignTab('a', 0)
    split.assignTab('b', 1)
    audio.apply()
    expect([silent('a'), silent('b')]).toEqual([false, true])

    audio.setMutedByUser('a', true)
    split.setActiveTile(1)
    audio.apply()
    expect([silent('a'), silent('b')]).toEqual([true, false])
  })

  it('does not make a tab the setting silenced loud just because its view went away', () => {
    const { split, audio, silent } = harness({ layout: '1x2', onlyActive: true })
    split.assignTab('a', 0)
    split.assignTab('b', 1)
    audio.apply()
    split.assignTab('b', null)
    audio.apply()
    expect(silent('b')).toBe(true)
    // And the menu and the speaker can still undo it.
    expect(audio.isMuted('b')).toBe(true)
    audio.setMutedByUser('b', false)
    expect(silent('b')).toBe(false)
  })

  it('is taken over from a tiled view that comes back with its own sounds', () => {
    const { split, audio, silent } = harness({ layout: '1x2' })
    split.assignTab('a', 0)
    split.assignTab('b', 1)
    audio.setMutedByUser('a', true)
    split.restoreView(
      {
        fractions: {},
        tileAudio: [
          { muted: false, volume: 1 },
          { muted: true, volume: 1 }
        ]
      },
      { width: 1000, height: 800 }
    )
    audio.adoptTiles()
    expect([silent('a'), silent('b')]).toEqual([false, true])
    audio.apply()
    expect([silent('a'), silent('b')]).toEqual([false, true])
  })
})
