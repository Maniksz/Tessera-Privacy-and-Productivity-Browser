import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { afterEach, describe, expect, it } from 'vitest'
import { DownloadsPage } from '@renderer-internal/DownloadsPage.js'
import type { DownloadEntry } from '@shared/downloads/model.js'
import { catalogs } from '@shared/i18n/catalog.js'
import type { OwnBrowserInternalBridge } from '../../src/preload/internal-api.js'

/**
 * Clearing the downloads list on a disk that refuses it.
 *
 * The store is empty in memory although its file is not, so the list comes back empty and the page has
 * to say what is left, in the user's language, and keep its button working.
 */

const finished: DownloadEntry = {
  id: 'dl-1',
  url: 'https://files.example/report.pdf',
  fileName: 'report.pdf',
  savePath: '/downloads/report.pdf',
  mimeType: 'application/pdf',
  totalBytes: 1000,
  receivedBytes: 1000,
  state: 'completed',
  startedAt: 0,
  endedAt: 1000,
  interruptReason: '',
  onDisk: true,
  canPause: false
}

function setBridge(bridge: OwnBrowserInternalBridge | undefined): void {
  Object.defineProperty(window, 'tesseraInternal', {
    value: bridge,
    configurable: true,
    writable: true
  })
}

/** The disk, as the page meets it: full until the test says otherwise. */
function installBridge(): { full: boolean } {
  const disk = { full: true }
  let downloads = [finished]
  const bridge = {
    invoke: (channel: string): Promise<unknown> => {
      switch (channel) {
        case 'i18n:getCatalog':
          return Promise.resolve({ locale: 'de', messages: catalogs.de })
        case 'downloads:list':
          return Promise.resolve({ downloads, privateWindow: false })
        case 'downloads:clear': {
          const removed = downloads.length
          downloads = []
          return disk.full
            ? Promise.reject(new Error('ENOSPC: no space left on device'))
            : Promise.resolve({ removed })
        }
        default:
          return Promise.reject(new Error(`unexpected channel ${channel}`))
      }
    },
    on: () => () => {},
    channels: { invoke: [], event: [] }
  }
  setBridge(bridge as unknown as OwnBrowserInternalBridge)
  return disk
}

afterEach(() => {
  cleanup()
  setBridge(undefined)
})

describe('clearing the downloads list', () => {
  it('says in the user’s language that the disk refused, and lets them try again', async () => {
    const disk = installBridge()
    render(<DownloadsPage />)
    await waitFor(() => expect(screen.getByText('report.pdf')).toBeTruthy())

    const button = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'Fertige Downloads aus der Liste entfernen'
    })
    fireEvent.click(button)
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(catalogs.de['storage.clearFailed'])
    )
    expect(screen.queryByText(/ENOSPC/)).toBeNull()
    await waitFor(() => expect(screen.queryByText('report.pdf')).toBeNull())
    expect(button.disabled).toBe(false)

    disk.full = false
    fireEvent.click(button)
    await waitFor(() => expect(button.disabled).toBe(true))
    expect(screen.queryByText(catalogs.de['storage.clearFailed'])).toBeNull()
  })
})
