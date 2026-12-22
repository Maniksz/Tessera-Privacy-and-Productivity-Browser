import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { LastWindowBooks } from '@main/browser/last-window-books.js'
import { ArrangementStore } from '@main/data/ArrangementStore.js'
import { TabGroupStore } from '@main/data/TabGroupStore.js'

/**
 * Which closed window's groups and tiled views survive it: the last one's, until another takes its place.
 */
const normal = { privateMode: false }
const secret = { privateMode: true }

describe('the books of a window that has closed', () => {
  it('forget its tabs at once while another ordinary window is open', () => {
    const forget = vi.fn()
    new LastWindowBooks().closed(normal, [normal], false, forget)
    expect(forget).toHaveBeenCalledTimes(1)
  })

  it('keep the last window, a private one beside it or not, until an ordinary one opens', () => {
    for (const stillOpen of [[], [secret]]) {
      const forget = vi.fn()
      const books = new LastWindowBooks()
      books.closed(normal, stillOpen, false, forget)
      books.opening(true)
      expect(forget).not.toHaveBeenCalled()

      books.opening(false)
      books.opening(false)
      expect(forget).toHaveBeenCalledTimes(1)
    }
  })

  it('stay as they are in a quit, and for a private window', () => {
    const forget = vi.fn()
    const books = new LastWindowBooks()
    books.closed(normal, [normal], true, forget)
    books.closed(normal, [], true, forget)
    books.closed(secret, [normal], false, forget)
    books.closed(secret, [], false, forget)
    books.opening(false)
    expect(forget).not.toHaveBeenCalled()
  })

  it('do not lose the last ordinary window to a private one closing after it', () => {
    const forget = vi.fn()
    const books = new LastWindowBooks()
    books.closed(normal, [secret], false, forget)
    books.closed(secret, [], false, vi.fn())
    books.opening(false)
    expect(forget).toHaveBeenCalledTimes(1)
  })

  it('drop every tab of a second-to-last window and leave the other window alone', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tessera-last-window-'))
    const groups = await TabGroupStore.open({ filePath: join(dir, 'g.json'), debounceMs: 0 })
    const views = await ArrangementStore.open({ filePath: join(dir, 'a.json'), debounceMs: 0 })
    const [closingGroups, otherGroups] = [groups.bookFor('normal'), groups.bookFor('normal')]
    const [closingViews, otherViews] = [views.bookFor('normal'), views.bookFor('normal')]
    const closing = { liveTabIds: ['a', 'b', 'c', 'start'], hiddenTabIds: [] }
    closingGroups.create({ tabIds: ['a', 'b'] })
    closingViews.create({ layoutId: '1+2', seats: ['b', 'c', 'start'] }, closing)
    otherGroups.create({ tabIds: ['x', 'y'] })

    // Its web pages go one by one, held; the start page goes with the window.
    closingGroups.hold()
    closingViews.hold()
    for (const tabId of ['a', 'b', 'c']) {
      closingGroups.removeTab(tabId)
      closingViews.removeTab(tabId)
    }
    // The other window works on meanwhile.
    otherViews.create(
      { layoutId: '1x2', seats: ['x', 'y'] },
      { liveTabIds: ['x', 'y'], hiddenTabIds: [] }
    )
    new LastWindowBooks().closed(normal, [normal], false, () => {
      closingGroups.release()
      closingViews.release()
      closingViews.forgetTabs(['start'])
    })

    expect(groups.list().map((group) => group.tabIds)).toEqual([['x', 'y']])
    expect(views.list().map((view) => view.seats)).toEqual([['x', 'y']])
    await Promise.all([groups.flush(), views.flush()])
  })
})
