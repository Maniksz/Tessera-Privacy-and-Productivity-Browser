/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentFeatures } from '@shared/filters/features.js'
import { COSMETIC_GENERIC_CHANNEL, RESURVEY_CHANNEL } from '@shared/filters/injection.js'

/**
 * The page half of the generic hiding rules: *what* is read when the page changes.
 *
 * The whole document is read once. After that only what was added or renamed is, because a page with a live
 * chat changes for as long as it is open, and reading all of it four times a second is work next to a video.
 * `cosmetic-survey.test.ts` has the rule for what counts as new; this file has the observer in front of it.
 */

const bus = vi.hoisted(() => {
  const sent: Array<{ channel: string; features: unknown }> = []
  const listeners = new Map<string, () => void>()
  return {
    sent,
    listeners,
    ipcRenderer: {
      on: (channel: string, listener: () => void): void => void listeners.set(channel, listener),
      send: (channel: string, _url: string, features: unknown): void => {
        sent.push({ channel, features })
      },
      sendSync: (): unknown => []
    }
  }
})

vi.mock('electron', () => ({
  ipcRenderer: bus.ipcRenderer,
  contextBridge: { executeInMainWorld: (): void => undefined }
}))

function reports(): DocumentFeatures[] {
  return bus.sent
    .filter(({ channel }) => channel === COSMETIC_GENERIC_CHANNEL)
    .map(({ features }) => features as DocumentFeatures)
}

/** Delivers the mutation records and lets the burst settle. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(300)
}

function div(className: string, html = ''): HTMLElement {
  const created = document.createElement('div')
  created.className = className
  created.innerHTML = html
  return created
}

const observers: MutationObserver[] = []
const NativeObserver = globalThis.MutationObserver

beforeEach(async () => {
  vi.useFakeTimers()
  globalThis.MutationObserver = class extends NativeObserver {
    constructor(callback: MutationCallback) {
      super(callback)
      observers.push(this)
    }
  }
  bus.sent.length = 0
  document.body.replaceChildren(div('page', '<p class="text"></p>'))
  vi.resetModules()
  const { installCosmeticFiltering } = await import('../../src/preload/cosmetic.js')
  installCosmeticFiltering()
})

afterEach(() => {
  for (const observer of observers.splice(0)) observer.disconnect()
  globalThis.MutationObserver = NativeObserver
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the generic survey', () => {
  it('reads the whole document once, when it is there', () => {
    expect(reports()).toHaveLength(1)
    expect(reports()[0]?.classes).toEqual(['page', 'text'])
  })

  it('reports an advert added later, with what is inside it', async () => {
    document.body.append(div('ad-slot', '<a id="ad-link" class="sponsored"></a>'))
    await settle()
    expect(reports()[1]).toEqual({
      classes: ['ad-slot', 'sponsored'],
      ids: ['ad-link'],
      tags: ['a']
    })
  })

  it('reports a class or an id given to an element that was already there', async () => {
    const page = document.querySelector('.page')
    page?.classList.add('is-ad')
    await settle()
    expect(reports()[1]?.classes).toEqual(['is-ad'])
    page?.setAttribute('id', 'takeover')
    await settle()
    expect(reports()[2]?.ids).toEqual(['takeover'])
  })

  it('never reads the whole document again, and asks nothing for more of the same', async () => {
    const whole = vi.spyOn(document, 'querySelectorAll')
    for (let line = 0; line < 20; line += 1) {
      document.body.append(div('text'))
      await settle()
    }
    expect(whole).not.toHaveBeenCalled()
    expect(reports()).toHaveLength(1)
  })

  it('reads a branch once when its parts were added one after the other', async () => {
    const outer = div('outer')
    const inner = div('inner')
    document.body.append(outer)
    outer.append(inner)
    inner.append(div('leaf'))
    const reread = vi.spyOn(inner, 'querySelectorAll')
    await settle()
    expect(reports()[1]?.classes).toEqual(['outer', 'inner', 'leaf'])
    expect(reread).not.toHaveBeenCalled()
  })

  it('skips what is gone again before the burst settles', async () => {
    const flash = div('flash')
    document.body.append(flash)
    flash.remove()
    await settle()
    expect(reports()).toHaveLength(1)
  })

  it('starts over when the core asks, with everything the page contains by then', async () => {
    document.body.append(div('ad-slot'))
    await settle()
    bus.listeners.get(RESURVEY_CHANNEL)?.()
    expect(reports()[2]?.classes).toEqual(['page', 'text', 'ad-slot'])
  })

  it('does no work for text and removals', async () => {
    const timer = vi.spyOn(globalThis, 'setTimeout')
    document.querySelector('.text')?.append('a new line')
    await Promise.resolve()
    document.querySelector('.text')?.remove()
    await Promise.resolve()
    expect(timer).not.toHaveBeenCalled()
  })
})
