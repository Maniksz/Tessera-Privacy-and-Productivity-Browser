import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ArrangementStore, type ArrangementBook } from '@main/data/ArrangementStore.js'
import { plainJsonDocumentCodec, type DocumentCodec } from '@main/data/JsonStore.js'
import type { Arrangement, ArrangementDocument, WindowTabs } from '@shared/arrangements/model.js'
import { DEFAULT_FRACTIONS, TILE_COUNT, type LayoutId } from '@shared/split/layout.js'

/**
 * The arrangement store: identity, the clock, the write path, and who is allowed to use it.
 *
 * Every rule about *what* an arrangement may be is asserted in `arrangements-model.test.ts`
 * against the pure functions. What is left for this file is the three things the model cannot
 * do — make an id, read the clock, reach the disk — plus the one thing only the store can get
 * wrong: handing a private window a book that writes.
 *
 * Ids and the clock are injected everywhere except the two tests that are *about* the
 * defaults, so nothing here depends on when the run happened or how many tests preceded it.
 *
 * "Nothing was written" is asserted against the filesystem rather than against the store's own
 * answer: a private window leaving no trace is the requirement, and the trace would be on disk.
 */

const T0 = 1_700_000_000_000

/** What a tile's sound is before anybody touches it. */
const LOUD = { muted: false, volume: 1 }

/**
 * The view a recording of this layout starts with: first tile active, default dividers, all loud.
 * Spelled out here rather than read from `defaultArrangementView`, so a store that wrote the wrong
 * defaults could not pass by agreeing with itself.
 */
function freshView(
  layoutId: LayoutId
): Pick<Arrangement, 'activeTile' | 'fractions' | 'tileAudio'> {
  return {
    activeTile: 0,
    fractions: { ...DEFAULT_FRACTIONS[layoutId] },
    tileAudio: Array.from({ length: TILE_COUNT[layoutId] }, () => ({ ...LOUD }))
  }
}

/** A window that owns these tabs and is hiding none of them. */
function windowWith(...liveTabIds: string[]): WindowTabs {
  return { liveTabIds, hiddenTabIds: [] }
}

interface Fixture {
  store: ArrangementStore
  filePath: string
}

async function openStore(
  options: { debounceMs?: number; seed?: unknown; codec?: boolean } = {}
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'tessera-arrangements-'))
  const filePath = join(dir, 'arrangements.json')
  if (options.seed !== undefined) {
    await writeFile(filePath, JSON.stringify(options.seed), 'utf8')
  }

  let sequence = 0
  const store = await ArrangementStore.open({
    filePath,
    // No debounce by default: the assertions read the file straight after a write.
    debounceMs: options.debounceMs ?? 0,
    generateId: () => {
      sequence += 1
      return `a${sequence}`
    },
    now: () => T0 + sequence * 1_000,
    ...(options.codec === true ? { codec: plainJsonDocumentCodec } : {})
  })
  return { store, filePath }
}

async function storedArrangements(filePath: string): Promise<Arrangement[]> {
  const text = await readFile(filePath, 'utf8')
  return (JSON.parse(text) as ArrangementDocument).arrangements
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * A codec that leaves nothing readable in the file.
 *
 * Not encryption — base64 hides nothing from anyone trying — but it stands in for the real
 * codec in the one respect that matters to a store: the bytes on disk are not the document. A
 * test using the *plain* codec cannot tell a store that forwards its codec from one that
 * ignores it, which is how such a forwarding stays unasserted.
 */
function sealingCodec(): DocumentCodec {
  const marker = 'sealed:'
  return {
    encode: (data) =>
      new TextEncoder().encode(
        `${marker}${Buffer.from(JSON.stringify(data), 'utf8').toString('base64')}`
      ),
    decode: (bytes) => {
      const text = new TextDecoder().decode(bytes)
      if (!text.startsWith(marker)) throw new Error('not written by this codec')
      return JSON.parse(
        Buffer.from(text.slice(marker.length), 'base64').toString('utf8')
      ) as unknown
    }
  }
}

/** A recording as the file holds one, so a fixture can be deliberately broken. */
function stored(
  id: string,
  layoutId: string,
  seats: unknown[],
  overrides: Record<string, unknown> = {}
): unknown {
  return { id, layoutId, seats, recordedAt: T0, ...overrides }
}

describe('ArrangementStore basics', () => {
  it('starts empty when there is no file yet', async () => {
    const { store, filePath } = await openStore()
    expect(store.list()).toEqual([])
    expect(store.recoveredFromInvalidFile).toBe(false)
    expect(await exists(filePath)).toBe(false)
  })

  it('answers the id it gave a new recording, and nothing for one it refused', async () => {
    // The one mutation that answers: whoever creates a recording is about to show it and has to
    // know which one it is (KTD1). A refusal — here a tab already in the first — is `undefined`.
    const { store } = await openStore()
    const live = windowWith('tab-1', 'tab-2', 'tab-3')
    expect(store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, live)).toBe('a1')
    expect(store.create({ layoutId: '1x2', seats: ['tab-2', 'tab-3'] }, live)).toBeUndefined()
    expect(store.list().map((entry) => entry.id)).toEqual(['a1'])
  })

  it('keeps the view a caller hands in', async () => {
    const { store } = await openStore()
    store.create(
      {
        layoutId: '1x2',
        seats: ['tab-1', 'tab-2'],
        activeTile: 1,
        fractions: { v: 0.3 },
        tileAudio: [LOUD, { muted: true, volume: 0.2 }]
      },
      windowWith('tab-1', 'tab-2')
    )
    expect(store.list()[0]).toMatchObject({
      activeTile: 1,
      fractions: { v: 0.3 },
      tileAudio: [LOUD, { muted: true, volume: 0.2 }]
    })
  })

  it('changes a recording under the id and the time it already had', async () => {
    const { store, filePath } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    store.update(
      'a1',
      { layoutId: '1+2', seats: ['tab-1', 'tab-3', 'tab-2'], activeTile: 1 },
      windowWith('tab-1', 'tab-2', 'tab-3')
    )
    await store.flush()
    expect(await storedArrangements(filePath)).toEqual([
      {
        id: 'a1',
        layoutId: '1+2',
        seats: ['tab-1', 'tab-3', 'tab-2'],
        ...freshView('1+2'),
        activeTile: 1,
        // The divider `1x2` and `1+2` share stays where it was, as in `SplitController.setLayout`.
        fractions: { v: 0.5, hRight: 0.5 },
        recordedAt: T0 + 1_000
      }
    ])
  })

  it('empties the tile of a tab that closed, and drops a recording left too thin', async () => {
    const { store, filePath } = await openStore()
    store.create(
      { layoutId: '1+2', seats: ['tab-1', 'tab-2', 'tab-3'] },
      windowWith('tab-1', 'tab-2', 'tab-3')
    )
    store.create({ layoutId: '1x2', seats: ['tab-4', 'tab-5'] }, windowWith('tab-4', 'tab-5'))
    store.removeTab('tab-2')
    store.removeTab('tab-5')
    await store.flush()
    expect((await storedArrangements(filePath)).map((entry) => [entry.id, entry.seats])).toEqual([
      ['a1', ['tab-1', null, 'tab-3']]
    ])
  })

  it('leaves the store alone for a closing tab no recording seats', async () => {
    // Every tab close in the window reaches this, and a write publishes: nothing to remove must
    // mean nothing written, or closing an ordinary tab would schedule a broadcast for nothing.
    const { store } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    const writes = vi.fn()
    store.onChange(writes)
    store.removeTab('tab-9')
    store.forgetTabs(['tab-9'])
    expect(writes).not.toHaveBeenCalled()
  })

  it('writes nothing for a creation it refused or a change that changes nothing (U2)', async () => {
    /*
      The window keeps its visible arrangement from inside the broadcast round, on every round, so a
      refusal that still reached the file would be a write per round for as long as the refusal
      stood. Only a document that moved is handed to the file.
    */
    const { store } = await openStore()
    const live = windowWith('tab-1', 'tab-2', 'tab-3')
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, live)
    const writes = vi.fn()
    store.onChange(writes)

    store.create({ layoutId: '1x2', seats: ['tab-2', 'tab-3'] }, live)
    store.update('a1', { layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, live)
    store.update('a1', { seats: ['tab-1', 'tab-9'] }, live)
    store.update('nope', { activeTile: 1 }, live)
    expect(writes).not.toHaveBeenCalled()

    store.update('a1', { activeTile: 1 }, live)
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('drops the arrangements that reach over a boundary of the member sets it is given', async () => {
    // KTD15, step 2: the pure pass, reached through the one store every ordinary window shares.
    const { store } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    store.create({ layoutId: '1x2', seats: ['tab-3', 'tab-4'] }, windowWith('tab-3', 'tab-4'))
    store.reconcile([['tab-1', 'tab-2', 'tab-3']])
    expect(store.list().map((entry) => entry.id)).toEqual(['a1'])
  })

  it("forgets every recording of a window's tabs at once", async () => {
    const { store } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    store.create({ layoutId: '1x2', seats: ['tab-3', 'tab-4'] }, windowWith('tab-3', 'tab-4'))
    store.create({ layoutId: '1x2', seats: ['tab-5', 'tab-6'] }, windowWith('tab-5', 'tab-6'))
    store.forgetTabs(['tab-1', 'tab-4'])
    expect(store.list().map((entry) => entry.id)).toEqual(['a3'])
  })

  it('evicts none of forty recordings, and all forty survive a save and a load (KTD3)', async () => {
    const { store, filePath } = await openStore()
    const live: string[] = []
    for (let index = 0; index < 40; index += 1) {
      live.push(`tab-${index}-a`, `tab-${index}-b`)
      store.create(
        { layoutId: '1x2', seats: [`tab-${index}-a`, `tab-${index}-b`] },
        windowWith(...live)
      )
    }
    await store.flush()

    const reopened = await ArrangementStore.open({ filePath, debounceMs: 0 })
    expect(reopened.list()).toHaveLength(40)
    expect(reopened.list()).toEqual(store.list())
  })

  it('records a tiling and puts it on disk with its layout and seating', async () => {
    const { store, filePath } = await openStore()
    store.create(
      { layoutId: '2x2', seats: ['tab-1', null, 'tab-2', null] },
      windowWith('tab-1', 'tab-2')
    )
    await store.flush()

    expect(await storedArrangements(filePath)).toEqual([
      {
        id: 'a1',
        layoutId: '2x2',
        seats: ['tab-1', null, 'tab-2', null],
        ...freshView('2x2'),
        recordedAt: T0 + 1_000
      }
    ])
  })

  it('brings a recording back, whole, after reopening the same file', async () => {
    /*
      The point of the store existing at all (R8/KD3). Both halves of a recording are asserted:
      the layout id and the seating *by position*, because a store that flattened the empty
      tiles away would still round-trip a list of tab ids and would restore the panes in the
      wrong places.
    */
    const { store, filePath } = await openStore()
    store.create({ layoutId: '1+2', seats: ['tab-1', null, 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    await store.flush()

    const reopened = await ArrangementStore.open({ filePath, debounceMs: 0 })
    expect(reopened.list()).toEqual([
      {
        id: 'a1',
        layoutId: '1+2',
        seats: ['tab-1', null, 'tab-2'],
        ...freshView('1+2'),
        recordedAt: T0 + 1_000
      }
    ])
  })

  it('hands out copies, so a caller cannot reseat the document', async () => {
    // `seats` is the array that makes a shallow copy a bug: a window holding a snapshot could
    // otherwise move a page between panes without going through a rule.
    const { store } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))

    store.list()[0]!.seats[0] = 'smuggled'
    store.arrangementOfTab('tab-2', windowWith('tab-1', 'tab-2'))!.seats[1] = 'smuggled'
    store.list()[0]!.tileAudio[0]!.muted = true

    expect(store.list()).toEqual([
      {
        id: 'a1',
        layoutId: '1x2',
        seats: ['tab-1', 'tab-2'],
        ...freshView('1x2'),
        recordedAt: T0 + 1_000
      }
    ])
  })

  it('looks a recording up by a tab, and only for the window that owns it', async () => {
    // The window-scoping parameters have to survive the trip through the store: dropped, a
    // click in one window would re-tile another (R16).
    const { store } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))

    expect(store.arrangementOfTab('tab-1', windowWith('tab-1', 'tab-2'))?.id).toBe('a1')
    expect(store.arrangementOfTab('tab-9', windowWith('tab-1', 'tab-2'))).toBeUndefined()
    expect(store.arrangementOfTab('tab-1', windowWith('tab-1'))).toBeUndefined()
    expect(
      store.arrangementOfTab('tab-1', { liveTabIds: ['tab-1', 'tab-2'], hiddenTabIds: ['tab-2'] })
    ).toBeUndefined()
  })

  it('refuses a draft naming a tab the calling window does not own', async () => {
    /*
      The rule is the model's; what is asserted here is that the store passes the window through
      instead of quietly recording on behalf of everybody. Dropped, one window's settle would
      write down an arrangement over tabs it does not own (R16).

      The refusal still reaches the disk as an unchanged document, and deliberately so: this
      store writes on every call because "did anything change" is the caller's question —
      `arrangementIsCurrent` is the gate, and it lives in the controller that settles, not here.
    */
    const { store, filePath } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1'))
    await store.flush()

    expect(store.list()).toEqual([])
    expect(await storedArrangements(filePath)).toEqual([])
  })

  it('forgets one recording by id and writes the removal down', async () => {
    const { store, filePath } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    store.create({ layoutId: '1x2', seats: ['tab-3', 'tab-4'] }, windowWith('tab-3', 'tab-4'))
    await store.flush()
    expect(await storedArrangements(filePath)).toHaveLength(2)

    store.forget('a1')
    await store.flush()
    expect((await storedArrangements(filePath)).map((entry) => entry.id)).toEqual(['a2'])
  })

  it('keeps only the tabs a session brought back', async () => {
    const { store, filePath } = await openStore()
    store.create(
      { layoutId: '2x2', seats: ['tab-1', 'tab-2', 'tab-3', null] },
      windowWith('tab-1', 'tab-2', 'tab-3')
    )
    store.create({ layoutId: '1x2', seats: ['tab-4', 'tab-5'] }, windowWith('tab-4', 'tab-5'))

    store.retainTabs(['tab-1', 'tab-2'])
    await store.flush()
    // The second recording fell below `MIN_ARRANGED_TILES` and went; the first kept its tiles
    // rather than closing the gap, which is what makes the pages come back where they were.
    expect(await storedArrangements(filePath)).toEqual([
      {
        id: 'a1',
        layoutId: '2x2',
        seats: ['tab-1', 'tab-2', null, null],
        ...freshView('2x2'),
        recordedAt: T0 + 1_000
      }
    ])
  })

  it('tells every listener about a change with the whole list, and stops when unsubscribed', async () => {
    const { store } = await openStore()
    const seen: string[][] = []
    const unsubscribe = store.onChange((arrangements) => seen.push(arrangements.map((a) => a.id)))

    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    store.create({ layoutId: '1x2', seats: ['tab-3', 'tab-4'] }, windowWith('tab-3', 'tab-4'))
    store.retainTabs(['tab-1', 'tab-2', 'tab-3', 'tab-4'])
    store.forget('a1')
    unsubscribe()
    store.forget('a2')

    // Every write operation, and each one carrying the full list rather than the entry that moved.
    expect(seen).toEqual([['a1'], ['a1', 'a2'], ['a1', 'a2'], ['a2']])
  })

  it('coalesces writes when a debounce is set, and flush gets them out', async () => {
    const { store, filePath } = await openStore({ debounceMs: 50 })
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    expect(await exists(filePath)).toBe(false)

    await store.flush()
    expect(await storedArrangements(filePath)).toHaveLength(1)
  })

  it('uses the coalescing window it was given, not the default one', async () => {
    /*
      `debounceMs: 0` means "write on every change", and `JsonStore` honours it without a timer
      at all. A store that dropped the option would fall back to 250 ms and still pass every
      other test here, because they all call `flush` first — so nothing would notice that a
      caller asking for an immediate write got a coalesced one, which on a shutdown path is the
      difference between the last change being on disk and being lost.
    */
    const scheduled = vi.spyOn(globalThis, 'setTimeout')
    try {
      const { store, filePath } = await openStore()
      // `open` is not what this is about; only the write the change triggers.
      scheduled.mockClear()
      store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
      expect(scheduled, 'the write was put behind a timer').not.toHaveBeenCalled()

      await store.flush()
      expect(await exists(filePath)).toBe(true)
    } finally {
      scheduled.mockRestore()
    }
  })

  it('works through an injected codec', async () => {
    const { store, filePath } = await openStore({ codec: true })
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    await store.flush()
    expect(await storedArrangements(filePath)).toHaveLength(1)
  })

  it('puts the codec between the recordings and the disk, not beside it', async () => {
    /*
      KTD9, and the reason it is a decision rather than a detail: `codec` is optional in the
      store options and `JsonStore` falls back to plain text without a word, so an omission
      produces neither a type error nor a red test anywhere else.

      The test above passes the *plain* codec, so the file looks identical whether the store
      forwards the codec or drops it. This one uses a codec whose output cannot be mistaken for
      JSON, and asserts that fact the way the plan states it: `JSON.parse` on the bytes fails.

      What is at stake is the same class of data the group file holds — which pages a person had
      open beside which, and when — sitting in the profile directory in clear text while the
      browser reports local data as encrypted.
    */
    const dir = await mkdtemp(join(tmpdir(), 'tessera-arrangements-sealed-'))
    const filePath = join(dir, 'arrangements.json')
    const store = await ArrangementStore.open({
      filePath,
      codec: sealingCodec(),
      debounceMs: 0,
      generateId: () => 'a1',
      now: () => T0
    })
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    await store.flush()

    const raw = await readFile(filePath, 'utf8')
    expect(
      () => {
        JSON.parse(raw)
      },
      raw.slice(0, 40)
    ).toThrow()
    expect(raw).not.toContain('tab-1')

    // And it reads its own writing back, so the codec is used in both directions.
    const reopened = await ArrangementStore.open({ filePath, codec: sealingCodec(), debounceMs: 0 })
    expect(reopened.list().map((entry) => entry.seats)).toEqual([['tab-1', 'tab-2']])
  })
})

describe('ArrangementStore defaults', () => {
  it('generates ids that do not collide', async () => {
    // The one place the default id generator is the subject rather than an obstacle.
    const dir = await mkdtemp(join(tmpdir(), 'tessera-arrangements-ids-'))
    const filePath = join(dir, 'arrangements.json')
    // Also the one place the default debounce is used, so the two writes are coalesced the way
    // they are in a running browser. `flush` cancels the pending timer.
    const store = await ArrangementStore.open({ filePath, now: () => T0 })
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    store.create({ layoutId: '1x2', seats: ['tab-3', 'tab-4'] }, windowWith('tab-3', 'tab-4'))

    const [first, second] = store.list()
    expect(first!.id).not.toBe(second!.id)
    // The whole shape, not just the prefix. Two recordings made in the same millisecond differ
    // only in the counter, so the counter is the part that has to move *forward*: `counter -= 1`
    // also produces distinct ids, and produces them as `ar-mabc--1` — still unique, still
    // stored, and no longer the readable `ar-<time>-<n>` the file is meant to be inspectable as.
    expect(first!.id).toMatch(/^ar-[0-9a-z]+-[0-9a-z]+$/)
    expect(second!.id).toMatch(/^ar-[0-9a-z]+-[0-9a-z]+$/)

    expect(await exists(filePath)).toBe(false)
    await store.flush()
    expect(await storedArrangements(filePath)).toHaveLength(2)
  })

  it('falls back to the real clock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tessera-arrangements-clock-'))
    const store = await ArrangementStore.open({
      filePath: join(dir, 'arrangements.json'),
      debounceMs: 0,
      generateId: () => 'a1'
    })
    const before = Date.now()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    const recordedAt = store.list()[0]!.recordedAt
    expect(recordedAt).toBeGreaterThanOrEqual(before)
    expect(recordedAt).toBeLessThanOrEqual(Date.now())
  })
})

describe('ArrangementStore repairing a damaged file', () => {
  it('starts from defaults when the file is not JSON at all', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tessera-arrangements-broken-'))
    const filePath = join(dir, 'arrangements.json')
    await writeFile(filePath, '{ not json', 'utf8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = await ArrangementStore.open({ filePath, debounceMs: 0 })
    expect(store.list()).toEqual([])
    expect(store.recoveredFromInvalidFile).toBe(true)
    warn.mockRestore()
  })

  it('starts from defaults when an id is not a string', async () => {
    // Identity is a *kind*, not an amount: a numeric id means the file is not one this browser
    // wrote, and defaults are the only safe answer.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { store } = await openStore({
      seed: { version: 1, arrangements: [stored('a-x', '1x2', ['tab-1', 'tab-2'], { id: 7 })] }
    })
    expect(store.list()).toEqual([])
    expect(store.recoveredFromInvalidFile).toBe(true)
    warn.mockRestore()
  })

  it('starts from defaults on a newer version, without writing over its file', async () => {
    // Degradable: a recording is one drag to rebuild, so this run works on defaults and a newer
    // build's file stays exactly as that build wrote it.
    const seed = { version: 3, arrangements: [stored('a-1', '1x2', ['tab-1', 'tab-2'])] }
    const { store, filePath } = await openStore({ seed })
    expect(store.list()).toEqual([])
    expect(store.recoveredFromInvalidFile).toBe(false)
    expect(store.loadReport).toEqual({
      outcome: { kind: 'newer', version: 3 },
      criticality: 'degradable'
    })

    store.create({ layoutId: '1x2', seats: ['tab-3', 'tab-4'] }, windowWith('tab-3', 'tab-4'))
    await store.flush()
    expect(await readFile(filePath, 'utf8')).toBe(JSON.stringify(seed))
  })

  it('copies a file it cannot read aside before starting from defaults', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { store, filePath } = await openStore({ seed: { version: 1, arrangements: 'none' } })
    expect(store.list()).toEqual([])
    expect(store.recoveredFromInvalidFile).toBe(true)
    expect(store.loadReport.outcome).toMatchObject({
      kind: 'invalid',
      copy: `${filePath}.unreadable`
    })
    warn.mockRestore()
  })

  it('keeps fields it does not know, so a newer build’s additions survive a save', async () => {
    const { store, filePath } = await openStore({
      seed: {
        version: 1,
        note: 'kept',
        arrangements: [{ ...(stored('a-1', '1x2', ['tab-1', 'tab-2']) as object), pinned: true }]
      }
    })
    store.create(
      { layoutId: '2x2', seats: ['tab-3', 'tab-4', null, null] },
      windowWith('tab-3', 'tab-4')
    )
    await store.flush()
    const written = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>
    expect(written['note']).toBe('kept')
    expect(written['arrangements']).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'a-1', pinned: true })])
    )
  })

  it('removes its copies on request, and a private book has none to remove', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { store, filePath } = await openStore({ seed: { version: 1, arrangements: 'none' } })
    expect(await exists(`${filePath}.unreadable`)).toBe(true)
    await store.discardCopies()
    expect(await exists(`${filePath}.unreadable`)).toBe(false)
    const book = store.bookFor('private') as ArrangementStore
    await expect(book.discardCopies()).resolves.toBeUndefined()
    // Nor a file to give up at panic.
    await expect(book.abandon()).resolves.toBeUndefined()
    expect(book.loadReport).toEqual({ outcome: { kind: 'missing' }, criticality: 'degradable' })
    warn.mockRestore()
  })

  it('drops a recording with an unrecognised layout instead of discarding the file', async () => {
    /*
      Two hands on one repair. The schema heals `9x9` to `1x1` — a version that dropped a layout
      must not cost the user every recording — and `1x1` is the one layout no real arrangement
      fits, so `repairArrangements` discards exactly that entry on load. The neighbouring
      recording survives, and the file counts as repaired rather than rejected.
    */
    const { store } = await openStore({
      seed: {
        version: 1,
        arrangements: [
          stored('a-bad', '9x9', ['tab-1', 'tab-2']),
          stored('a-good', '1x2', ['tab-1', 'tab-2'])
        ]
      }
    })

    expect(store.list().map((entry) => entry.id)).toEqual(['a-good'])
    expect(store.recoveredFromInvalidFile).toBe(false)
  })

  it('repairs the invariants rather than throwing the file away', async () => {
    const { store } = await openStore({
      seed: {
        version: 1,
        arrangements: [
          // A seating of the wrong length for its layout.
          stored('a-short', '2x2', ['tab-1', 'tab-2']),
          // One tab in two tiles.
          stored('a-twice', '1x2', ['tab-3', 'tab-3']),
          // Fewer seated tabs than an arrangement needs.
          stored('a-thin', '1x2', ['tab-4', null]),
          stored('a-keep', '1x2', ['tab-5', 'tab-6']),
          // A duplicate id is one recording as far as `forget` is concerned.
          stored('a-keep', '1x2', ['tab-7', 'tab-8'])
        ]
      }
    })

    expect(store.list().map((entry) => [entry.id, entry.seats])).toEqual([
      ['a-keep', ['tab-5', 'tab-6']]
    ])
    expect(store.recoveredFromInvalidFile).toBe(false)
  })

  it('keeps every recording of a long file, because there is no cap to trim to (KTD3)', async () => {
    const arrangements = Array.from({ length: 40 }, (_, index) =>
      stored(`a${index}`, '1x2', [`tab-${index}-a`, `tab-${index}-b`])
    )
    const { store } = await openStore({ seed: { version: 1, arrangements } })
    expect(store.list()).toHaveLength(40)
  })

  it('heals a seat that is not a tab id instead of losing the recording', async () => {
    const { store } = await openStore({
      seed: {
        version: 1,
        arrangements: [stored('a-x', '1+2', ['tab-1', 42, 'tab-2'])]
      }
    })
    expect(store.list()).toEqual([
      {
        id: 'a-x',
        layoutId: '1+2',
        seats: ['tab-1', null, 'tab-2'],
        ...freshView('1+2'),
        recordedAt: T0
      }
    ])
    expect(store.recoveredFromInvalidFile).toBe(false)
  })
})

describe('ArrangementStore migrating a version-1 file (KTD15, step 1)', () => {
  it('loads a recording without a view as version 2, under the same id, with the view it starts with', async () => {
    const { store } = await openStore({
      seed: { version: 1, arrangements: [stored('a-old', '1x2', ['tab-1', 'tab-2'])] }
    })
    expect(store.loadReport.outcome).toMatchObject({ kind: 'migrated', fromVersion: 1 })
    expect(store.list()).toEqual([
      {
        id: 'a-old',
        layoutId: '1x2',
        seats: ['tab-1', 'tab-2'],
        ...freshView('1x2'),
        recordedAt: T0
      }
    ])
    // Nothing about the upgrade is damage, so nothing warns the user about it.
    expect(store.recoveredFromInvalidFile).toBe(false)
  })

  it('writes the migrated file at open and keeps the original beside it', async () => {
    const seed = { version: 1, arrangements: [stored('a-old', '1x3', ['tab-1', 'tab-2', null])] }
    const { filePath } = await openStore({ seed })

    expect(JSON.parse(await readFile(filePath, 'utf8'))).toMatchObject({ version: 2 })
    expect(await storedArrangements(filePath)).toEqual([
      {
        id: 'a-old',
        layoutId: '1x3',
        seats: ['tab-1', 'tab-2', null],
        ...freshView('1x3'),
        recordedAt: T0
      }
    ])
    expect(await readFile(`${filePath}.v1.bak`, 'utf8')).toBe(JSON.stringify(seed))
  })

  it('adds only what is missing, and leaves a layout it does not know to the schema', async () => {
    // A view already there — from a build that wrote one early — is not overwritten, and an entry
    // whose layout this build does not have gets no invented dividers: the schema heals its layout
    // to `1x1` and `repairArrangements` drops it, exactly as it did at version 1.
    const { store } = await openStore({
      seed: {
        version: 1,
        arrangements: [
          stored('a-kept', '1x2', ['tab-1', 'tab-2'], { activeTile: 1 }),
          stored('a-gone', '9x9', ['tab-3', 'tab-4'])
        ]
      }
    })
    expect(store.list()).toEqual([
      {
        id: 'a-kept',
        layoutId: '1x2',
        seats: ['tab-1', 'tab-2'],
        ...freshView('1x2'),
        activeTile: 1,
        recordedAt: T0
      }
    ])
  })

  it('passes what is not an arrangement on untouched, for the schema to judge', async () => {
    // The migration never decides on its own that a file is broken; the schema does, as before.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { store } = await openStore({
      seed: { version: 1, arrangements: [stored('a-1', '1x2', ['tab-1', 'tab-2']), 'junk'] }
    })
    expect(store.list()).toEqual([])
    expect(store.recoveredFromInvalidFile).toBe(true)
    warn.mockRestore()
  })

  it('reads a version-2 file as current and leaves it as it is', async () => {
    const seed = {
      version: 2,
      arrangements: [
        { ...(stored('a-1', '1x2', ['tab-1', 'tab-2']) as object), ...freshView('1x2') }
      ]
    }
    const { store, filePath } = await openStore({ seed })
    expect(store.loadReport.outcome).toEqual({ kind: 'current' })
    expect(await readFile(filePath, 'utf8')).toBe(JSON.stringify(seed))
    expect(await exists(`${filePath}.v1.bak`)).toBe(false)
  })
})

describe('a book held while its window closes', () => {
  it('replays a created and a changed view without undoing another window', async () => {
    const { store } = await openStore()
    const closing = store.bookFor('normal')
    const other = store.bookFor('normal')
    const own = windowWith('tab-1', 'tab-2', 'tab-3')
    closing.hold()
    const id = closing.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, own)
    closing.update(id!, { seats: ['tab-1', 'tab-3'] }, own)
    other.create({ layoutId: '1x2', seats: ['tab-8', 'tab-9'] }, windowWith('tab-8', 'tab-9'))
    expect(store.list().map((view) => view.seats)).toEqual([['tab-8', 'tab-9']])

    closing.release()

    expect(store.list().map((view) => view.seats)).toEqual([
      ['tab-8', 'tab-9'],
      ['tab-1', 'tab-3']
    ])
    expect(store.list()[1]?.id).toBe(id)
  })
})

describe('a private window stores nothing', () => {
  it('hands every normal window a book over the one document', async () => {
    const { store } = await openStore()
    const book = store.bookFor('normal')
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    book.create({ layoutId: '1x2', seats: ['tab-3', 'tab-4'] }, windowWith('tab-3', 'tab-4'))

    expect(book.list()).toHaveLength(2)
    expect(store.list()).toEqual(book.list())
    expect(store.bookFor('normal').list()).toEqual(book.list())
  })

  it('never touches the file, however much a private window does', async () => {
    const { store, filePath } = await openStore()
    const book = store.bookFor('private')

    book.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    book.create(
      { layoutId: '2x2', seats: ['tab-3', 'tab-4', null, null] },
      windowWith('tab-3', 'tab-4')
    )
    book.retainTabs(['tab-1', 'tab-2', 'tab-3', 'tab-4'])
    book.update(book.list()[1]!.id, { activeTile: 1 }, windowWith('tab-3', 'tab-4'))
    book.create({ layoutId: '1x2', seats: ['tab-5', 'tab-6'] }, windowWith('tab-5', 'tab-6'))
    book.create({ layoutId: '1x2', seats: ['tab-7', 'tab-8'] }, windowWith('tab-7', 'tab-8'))
    book.removeTab('tab-5')
    book.forgetTabs(['tab-7'])
    book.forget(book.list()[0]!.id)
    await book.flush()

    expect(book.list()).toHaveLength(1)
    expect(book.list()[0]?.activeTile).toBe(1)
    // The file was never created, and the normal session never heard about any of it.
    expect(await exists(filePath)).toBe(false)
    expect(store.list()).toEqual([])
  })

  it('cannot see the normal session’s recordings', async () => {
    const { store } = await openStore()
    store.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    expect(store.bookFor('private').list()).toEqual([])
  })

  it('gives each private window its own recordings', async () => {
    const { store } = await openStore()
    const first = store.bookFor('private')
    const second = store.bookFor('private')

    first.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    expect(second.list()).toEqual([])
    expect(second.arrangementOfTab('tab-1', windowWith('tab-1', 'tab-2'))).toBeUndefined()
    expect(first.list()).toHaveLength(1)
  })

  it('obeys the same rules as the persisting one', async () => {
    const { store } = await openStore()
    const book = store.bookFor('private')
    // One tab in two tiles is not an arrangement, here as anywhere.
    book.create({ layoutId: '1x2', seats: ['tab-1', 'tab-1'] }, windowWith('tab-1'))
    expect(book.list()).toEqual([])

    book.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    expect(book.arrangementOfTab('tab-2', windowWith('tab-1', 'tab-2'))?.layoutId).toBe('1x2')
  })

  it('notifies and unsubscribes like the persisting one', async () => {
    const { store } = await openStore()
    const book = store.bookFor('private')
    const seen: number[] = []
    const unsubscribe = book.onChange((arrangements) => seen.push(arrangements.length))

    book.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))
    unsubscribe()
    book.create({ layoutId: '1x2', seats: ['tab-3', 'tab-4'] }, windowWith('tab-3', 'tab-4'))
    expect(seen).toEqual([1])
  })

  it('lets one bad listener not stop the others', async () => {
    const { store } = await openStore()
    const book: ArrangementBook = store.bookFor('private')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const reached: string[] = []

    book.onChange(() => {
      throw new Error('listener is broken')
    })
    book.onChange(() => reached.push('second'))
    book.create({ layoutId: '1x2', seats: ['tab-1', 'tab-2'] }, windowWith('tab-1', 'tab-2'))

    expect(reached).toEqual(['second'])
    // Named, not merely logged. A private window's book is the one place a listener can throw
    // with nothing else watching, and an anonymous console line leaves the reader unable to tell
    // which subsystem swallowed the error.
    expect(error).toHaveBeenCalledWith('[arrangements] listener threw:', expect.any(Error))
    error.mockRestore()
  })

  it('has nothing to recover from, because it has no file', async () => {
    const { store } = await openStore()
    expect(store.bookFor('private').recoveredFromInvalidFile).toBe(false)
  })
})
