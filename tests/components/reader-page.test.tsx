import { cleanup, render, screen } from '@testing-library/preact'
import { afterEach, describe, expect, it } from 'vitest'
import { ReaderPage } from '@renderer-internal/ReaderPage.js'
import { DEFAULT_LOCALE, catalogs } from '@shared/i18n/catalog.js'
import type { ReaderOutcome } from '@shared/reader/outcome.js'

/** The two sentences on the reader page that carry a value: who wrote it, and why it was refused. */

const measurement = {
  mass: 120,
  documentMass: 400,
  required: 600,
  blocks: 2,
  linkDensity: 0,
  truncated: false
}

function open(outcome: ReaderOutcome): void {
  const bridge = {
    invoke: (channel: string): Promise<unknown> =>
      Promise.resolve(
        channel === 'reader:get'
          ? outcome
          : { locale: DEFAULT_LOCALE, messages: catalogs[DEFAULT_LOCALE] }
      ),
    on: () => () => {},
    channels: { invoke: [], event: [] }
  }
  Object.defineProperty(window, 'tesseraInternal', { value: bridge, configurable: true })
  window.history.replaceState(null, '', '/?id=r1')
  render(<ReaderPage />)
}

afterEach(() => {
  cleanup()
})

describe('the reader page', () => {
  it('names the author', async () => {
    open({
      kind: 'article',
      url: 'https://magazine.example/green',
      article: { title: 'Green', byline: 'Mara', publishedAt: null, lang: null, blocks: [] },
      measurement
    })
    expect(await screen.findByText('By Mara')).toBeTruthy()
  })

  it('says how much text it found and how much it needs', async () => {
    open({
      kind: 'refused',
      url: 'https://magazine.example/',
      reason: 'too-little-prose',
      measurement
    })
    const line = await screen.findByText(/120/)
    expect(line.textContent).toContain('600')
    expect(document.body.textContent).not.toMatch(/\{\w+\}/)
  })
})
