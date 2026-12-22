import { describe, expect, it, vi } from 'vitest'
import { holdable, type Holdable } from '@shared/holdable.js'

/** A document two windows share, as the stores' cells keep one. */
function document(items: readonly string[]): {
  read: () => readonly string[]
  write: ReturnType<typeof vi.fn<(mutate: (items: readonly string[]) => string[]) => void>>
} {
  let held = items
  return {
    read: () => held,
    write: vi.fn((mutate) => {
      held = mutate(held)
    })
  }
}

type Cell = ReturnType<typeof document>
const over = (cell: Cell): Cell & Holdable => holdable<string, Cell>(cell)
const without =
  (gone: string) =>
  (items: readonly string[]): string[] =>
    items.filter((item) => item !== gone)
const and =
  (added: string) =>
  (items: readonly string[]): string[] => [...items, added]

describe('a cell whose writes can be held', () => {
  it('writes through while nothing is held', () => {
    const shared = document(['a', 'b'])
    const cell = over(shared)
    cell.write(without('a'))
    expect(shared.read()).toEqual(['b'])
    expect(cell.read()).toEqual(['b'])
  })

  it('answers with its held writes and keeps them from the document', () => {
    const shared = document(['a', 'b', 'c'])
    const cell = over(shared)
    cell.hold()
    cell.write(without('a'))
    cell.write(without('b'))
    expect(cell.read()).toEqual(['c'])
    expect(shared.read()).toEqual(['a', 'b', 'c'])
    expect(shared.write).not.toHaveBeenCalled()
  })

  it('replays them on release as one write, over what others wrote meanwhile', () => {
    const shared = document(['a', 'b'])
    const closing = over(shared)
    const other = over(shared)
    closing.hold()
    closing.write(without('a'))
    closing.write(and('c'))
    other.write(and('theirs'))
    closing.release()

    expect(shared.read()).toEqual(['b', 'theirs', 'c'])
    expect(closing.read()).toEqual(shared.read())
    expect(shared.write).toHaveBeenCalledTimes(2)

    // Released is over: the next write lands at once, and a second release has nothing left.
    closing.write(without('b'))
    closing.release()
    expect(shared.read()).toEqual(['theirs', 'c'])
    expect(shared.write).toHaveBeenCalledTimes(3)
  })

  it('writes nothing on release when nothing happened, held or not', () => {
    const shared = document(['a'])
    const cell = over(shared)
    cell.release()
    cell.hold()
    cell.release()
    expect(shared.write).not.toHaveBeenCalled()
  })

  it('keeps its held writes when it is held a second time', () => {
    const shared = document(['a', 'b'])
    const cell = over(shared)
    cell.hold()
    cell.write(without('a'))
    cell.hold()
    expect(cell.read()).toEqual(['b'])
    cell.release()
    expect(shared.read()).toEqual(['b'])
  })
})
