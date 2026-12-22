/**
 * What the next start reads about a window, held while that window closes.
 *
 * A window closes tab by tab, because each page may object, and every tab that goes is written down as
 * closed. For the last window that is wrong three times over: its session slot, its tab groups and its tiled
 * views are what the next start brings back, and by the time the window has gone they would describe what the
 * closing had left of it. So the close contract holds all three before it asks the first tab.
 */
export interface Holdable {
  /** The window has begun to close: what is stored stays as it is until `release`. */
  hold(): void
  /** What happened while held counts after all, because the user stayed: it is stored now. */
  release(): void
}

/** The part of a store's cell that holding is about. */
interface ListCell<Item> {
  read(): readonly Item[]
  write(mutate: (items: readonly Item[]) => Item[]): void
}

/**
 * A cell whose writes can be held back.
 *
 * Held, it goes on answering as if every write had landed — the window still draws its strip from it while its
 * pages are being asked — but the cell underneath sees none of them. `release` hands them down as one write, and
 * replays them rather than handing down the result, because the document is shared: another window may have
 * changed its own part in the meantime.
 *
 * Never released is the ordinary end. A last window that has gone takes its held writes with it.
 */
export function holdable<Item, Cell extends ListCell<Item>>(cell: Cell): Cell & Holdable {
  type Write = (items: readonly Item[]) => Item[]
  let draft: readonly Item[] | null = null
  let held: Write[] = []

  return {
    ...cell,
    read: () => draft ?? cell.read(),
    write: (mutate: Write) => {
      if (draft === null) {
        cell.write(mutate)
        return
      }
      draft = mutate(draft)
      held.push(mutate)
    },
    hold: () => {
      draft ??= cell.read()
    },
    release: () => {
      const writes = held
      draft = null
      held = []
      if (writes.length === 0) return
      cell.write((items) => writes.reduce((current, write) => write(current), [...items]))
    }
  }
}
