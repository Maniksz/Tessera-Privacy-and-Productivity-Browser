import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PasswordsPage } from '@renderer-internal/PasswordsPage.js'
import { catalogs } from '@shared/i18n/catalog.js'
import type { PasswordSummary } from '@shared/passwords/model.js'
import type { VaultStatus } from '@shared/passwords/vault.js'
import type { OwnBrowserInternalBridge } from '../../src/preload/internal-api.js'

/**
 * What the passwords page says about a vault document that did not load cleanly (R3, AE2).
 *
 * The core decides and the page only reports, so the bridge answers with a `VaultStatus` and the
 * assertions are on the sentences a user reads — in German, because the catalogue the core sends is
 * what the page draws, and the German count sentence is the one the plan names.
 */

function setBridge(bridge: OwnBrowserInternalBridge | undefined): void {
  Object.defineProperty(window, 'tesseraInternal', {
    value: bridge,
    configurable: true,
    writable: true
  })
}

const alice: PasswordSummary = {
  id: 'pw-1',
  origin: 'https://example.com',
  username: 'alice',
  createdAt: 0,
  updatedAt: 0,
  lastUsedAt: null
}

function installBridge(
  document: Partial<VaultStatus>,
  {
    credentials = [alice],
    afterRemoval = {}
  }: {
    readonly credentials?: readonly PasswordSummary[]
    readonly afterRemoval?: Partial<VaultStatus>
  } = {}
): void {
  let vault: VaultStatus = {
    protection: 'keystore',
    unlocked: true,
    unreadable: false,
    idleTimeoutMs: 600_000,
    ...document
  }
  const bridge = {
    invoke: (channel: string): Promise<unknown> => {
      switch (channel) {
        case 'i18n:getCatalog':
          return Promise.resolve({ locale: 'de', messages: catalogs.de })
        case 'passwords:list':
          return Promise.resolve({ credentials, neverSaved: [], vault })
        case 'passwords:remove':
          vault = { ...vault, ...afterRemoval }
          return Promise.resolve({ removed: true })
        default:
          return Promise.reject(new Error(`unexpected channel ${channel}`))
      }
    },
    on: () => () => {},
    channels: { invoke: [], event: [] }
  }
  setBridge(bridge as unknown as OwnBrowserInternalBridge)
}

async function rendered(
  document: Partial<VaultStatus>,
  afterRemoval: Partial<VaultStatus> = {}
): Promise<void> {
  installBridge(document, { afterRemoval })
  render(<PasswordsPage />)
  await waitFor(() => expect(screen.getByText('alice')).toBeTruthy())
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setBridge(undefined)
})

describe('entries the vault could not read', () => {
  it('counts one in the singular', async () => {
    await rendered({ unreadableEntries: 1 })
    expect(screen.getByText(/^1 Eintrag konnte nicht gelesen werden/)).toBeTruthy()
  })

  it('counts several in the plural', async () => {
    await rendered({ unreadableEntries: 3 })
    expect(screen.getByText(/^3 Einträge konnten nicht gelesen werden/)).toBeTruthy()
  })

  it('says nothing when every entry was readable', async () => {
    await rendered({})
    expect(screen.queryByText(/nicht gelesen werden/)).toBeNull()
    expect(screen.queryByText(/neuere Version/)).toBeNull()
    expect(screen.queryByText(/nicht sichern/)).toBeNull()
  })
})

describe('a vault document this version cannot write back', () => {
  it('says a newer version wrote it, and not that a backup failed', async () => {
    await rendered({ newer: true, readOnly: true })
    expect(screen.getByText(/neuere Version/)).toBeTruthy()
    expect(screen.queryByText(/nicht sichern/)).toBeNull()
  })

  it('names the copy of a document it could not use', async () => {
    await rendered({ invalid: true })
    expect(screen.getByText(/passwords\.json\.unreadable/)).toBeTruthy()
  })

  it('does not claim a copy that could not be made', async () => {
    await rendered({ invalid: true, readOnly: true })
    expect(screen.queryByText(/passwords\.json\.unreadable/)).toBeNull()
    expect(screen.getByText(/nicht sichern/)).toBeTruthy()
  })
})

describe('a weak key store', () => {
  /*
    R14: Linux without a keyring. The page reads the protection the core derived for this run, so the
    sentence changes although the key file does not.
  */
  it('calls the key store weak when a master password guards the vault', async () => {
    await rendered({ protection: 'weak-keystore+master' })
    const note = screen.getByRole('note')
    expect(note.textContent).toMatch(/schwach/)
    expect(note.textContent).toMatch(/Master-Passwort/)
    expect(note.className).not.toMatch(/exposed/)
  })

  it('says plainly that a vault with no master password has no real protection', async () => {
    await rendered({ protection: 'weak-keystore' })
    const note = screen.getByRole('note')
    expect(note.textContent).toMatch(/^Kein echter Schutz/)
    // Set apart from the calm note every vault gets: this one is the key lying beside the file.
    expect(note.className).toMatch(/passwords__protection--exposed/)
  })

  it('sets the plain vault apart the same way, and a protected one not', async () => {
    await rendered({ protection: 'plain' })
    expect(screen.getByRole('note').className).toMatch(/passwords__protection--exposed/)
    cleanup()
    await rendered({ protection: 'keystore' })
    expect(screen.getByRole('note').className).not.toMatch(/exposed/)
  })
})

describe('a key file this version cannot open', () => {
  const RESET = 'Alle gespeicherten Passwörter löschen'

  it('says a newer version wrote the key and offers no reset', async () => {
    await rendered({ unlocked: false, unreadable: true, newer: true })
    expect(screen.getByText(/neuere Version hat den Schlüssel/)).toBeTruthy()
    // Not the damaged-file sentence, which suggests starting a new vault.
    expect(screen.queryByText(/neu anfangen/)).toBeNull()
    // Nor the document's own line, which is about an open vault.
    expect(screen.queryByText(/lässt sich aber nicht ändern/)).toBeNull()
    expect(screen.queryByRole('button', { name: RESET })).toBeNull()
  })

  it('still offers the reset for a damaged key file', async () => {
    await rendered({ unlocked: false, unreadable: true })
    expect(screen.getByText(/neu anfangen/)).toBeTruthy()
    expect(screen.getByRole('button', { name: RESET })).toBeTruthy()
  })
})

describe('a vault that shows no entries', () => {
  const EMPTY = 'Noch keine Passwörter gespeichert.'
  const LOCKED = 'Entsperre den Tresor, um deine Passwörter zu sehen.'

  async function opened(document: Partial<VaultStatus>): Promise<void> {
    installBridge(document, { credentials: [] })
    render(<PasswordsPage />)
    await waitFor(() => expect(screen.getByRole('searchbox')).toBeTruthy())
  }

  it('does not call a locked one empty', async () => {
    await opened({ protection: 'keystore+master', unlocked: false })
    expect(await screen.findByText(LOCKED)).toBeTruthy()
    expect(screen.queryByText(EMPTY)).toBeNull()
  })

  it('does not say a search found nothing while it is locked', async () => {
    await opened({ protection: 'keystore+master', unlocked: false })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'bank' } })
    expect(await screen.findByText(LOCKED)).toBeTruthy()
    expect(screen.queryByText(/Kein Eintrag passt/)).toBeNull()
  })

  it('leaves an unreadable one to its own explanation', async () => {
    await opened({ unlocked: false, unreadable: true })
    await screen.findByText(catalogs.de['passwords.unreadableTitle'])
    expect(screen.queryByText(EMPTY)).toBeNull()
    expect(screen.queryByText(LOCKED)).toBeNull()
  })

  it('still says so when an open one is empty', async () => {
    await opened({ unlocked: true })
    expect(await screen.findByText(EMPTY)).toBeTruthy()
  })
})

describe('a change that did not reach the disk', () => {
  const failed = /konnte nicht auf die Festplatte geschrieben werden/

  async function removeAlice(afterRemoval: Partial<VaultStatus>): Promise<void> {
    vi.stubGlobal('confirm', () => true)
    await rendered({}, afterRemoval)
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(
      screen.getByRole('button', { name: 'Eintrag für https://example.com entfernen' })
    )
  }

  it('is said as an alert, and not beside a success', async () => {
    await removeAlice({ notWritten: true })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(failed))
    expect(screen.queryByText('Eintrag entfernt')).toBeNull()
  })

  it('leaves the usual confirmation alone when the write worked', async () => {
    await removeAlice({})
    await waitFor(() => expect(screen.getByText('Eintrag entfernt')).toBeTruthy())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says after a lock that the changes are lost, not that they will be tried again', async () => {
    await rendered({ unlocked: false, notWritten: true })
    const alert = screen.getByRole('alert').textContent
    expect(alert).toMatch(/verloren/)
    expect(alert).not.toMatch(/noch einmal/)
  })
})
