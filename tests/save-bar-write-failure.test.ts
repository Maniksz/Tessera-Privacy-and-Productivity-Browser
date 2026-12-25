import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindowController } from '@main/browser/BrowserWindowController.js'
import type { SafeStorageLike } from '@main/crypto/local-data-key.js'
import { installAutofill } from '@main/passwords/install-autofill.js'
import { PasswordVault } from '@main/passwords/PasswordVault.js'
import { AUTOFILL_SAVE_ANSWER_CHANNEL, AUTOFILL_SUBMIT_CHANNEL } from '@shared/passwords/wire.js'

/**
 * "Save" on the save bar, on a disk that refuses the write: from the page's message to the native box.
 *
 * The vault, its file and the wiring are the real ones. Only Electron is replaced, at the two places
 * the wiring meets it: the view that sends the messages, and the box.
 */

const { app, showMessageBox } = vi.hoisted(() => {
  const listeners: Array<(event: unknown, contents: unknown) => void> = []
  return {
    app: {
      listeners,
      on: (_name: string, listener: (event: unknown, contents: unknown) => void) => {
        listeners.push(listener)
      }
    },
    showMessageBox: vi.fn((..._args: unknown[]) => Promise.resolve({ response: 0 }))
  }
})
vi.mock('electron', () => ({ app, dialog: { showMessageBox } }))

const LOGIN_URL = 'https://example.com/login'
/** The form as the page's preload reports it; a submission without one is refused. */
const SIGN_IN_FORM = {
  action: '/session',
  fields: ['username', 'current-password'].map((autocomplete) => ({
    type: autocomplete === 'username' ? 'text' : 'password',
    name: autocomplete,
    id: '',
    autocomplete,
    visible: true,
    editable: true,
    hasValue: true
  }))
}
const WARNING = /konnte nicht auf die Festplatte geschrieben werden/

const safeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (plainText) => Buffer.from(plainText, 'utf8'),
  decryptString: (encrypted) => encrypted.toString('utf8')
}

/** A tab's contents, as far as the wiring listens to them. */
class FakeContents extends EventEmitter {
  readonly id = 7
  readonly send = vi.fn()
  isDestroyed(): boolean {
    return false
  }

  /** A message from the top frame of the sign-in page. */
  fromPage(channel: string, payload: unknown): void {
    const top = { url: LOGIN_URL, parent: null }
    this.emit('ipc-message', { senderFrame: { ...top, top } }, channel, payload)
  }

  signIn(): void {
    this.fromPage(AUTOFILL_SUBMIT_CHANNEL, {
      form: SIGN_IN_FORM,
      username: 'alice',
      password: 'invented-secret'
    })
  }

  answer(answer: 'save' | 'never'): void {
    this.fromPage(AUTOFILL_SAVE_ANSWER_CHANNEL, answer)
  }
}

const nativeWindow = { name: 'the window the tab is in' }

interface Fixture {
  readonly vault: PasswordVault
  readonly contents: FakeContents
  readonly documentPath: string
  /** The window the tab is in; `undefined` once it has closed. */
  readonly tab: { window: BrowserWindowController | undefined }
}

async function signInPage(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'tessera-save-bar-'))
  const documentPath = join(dir, 'passwords.json')
  const vault = await PasswordVault.open({
    keyFilePath: join(dir, 'passwords.key'),
    documentPath,
    safeStorage,
    previousCodec: null,
    idleSweepMs: 0,
    debounceMs: 60_000
  })
  const controller: unknown = { privateMode: false, window: nativeWindow }
  const tab: Fixture['tab'] = { window: controller as BrowserWindowController }
  installAutofill({
    vault,
    prompt: { requestUnlock: () => undefined } as never,
    windows: () => ({ controllers: [], controllerForWebContents: () => tab.window }),
    enabled: () => true,
    locale: () => 'de'
  })
  const contents = new FakeContents()
  for (const listener of app.listeners) listener({}, contents)
  return { vault, contents, documentPath, tab }
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  showMessageBox.mockReset().mockResolvedValue({ response: 0 })
  app.listeners.length = 0
})

describe('an answer on the save bar that did not reach the disk', () => {
  it.each(['save', 'never'] as const)(
    'is said in a native box over the window, for "%s"',
    async (answer) => {
      const { vault, contents, documentPath } = await signInPage()
      // A directory in the file's place: the rename onto it fails on every platform.
      await mkdir(documentPath)

      contents.signIn()
      contents.answer(answer)

      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1))
      expect(showMessageBox).toHaveBeenCalledWith(nativeWindow, {
        type: 'warning',
        message: expect.stringMatching(WARNING) as string
      })
      expect(vault.status().notWritten).toBe(true)
    }
  )

  it('is still said when the window has closed by the time the disk refuses', async () => {
    const { contents, documentPath, tab } = await signInPage()
    await mkdir(documentPath)
    contents.signIn()
    contents.answer('save')
    tab.window = undefined

    await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1))
    expect(showMessageBox.mock.calls[0]).toEqual([
      { type: 'warning', message: expect.stringMatching(WARNING) as string }
    ])
  })

  it('is not lost: the next write on a working disk carries it', async () => {
    const { vault, contents, documentPath } = await signInPage()
    await mkdir(documentPath)
    contents.signIn()
    contents.answer('save')
    await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1))

    await rmdir(documentPath)
    await vault.flush()
    expect(vault.status().notWritten).toBeUndefined()
    expect(vault.list().map((entry) => entry.username)).toEqual(['alice'])
  })

  it('shows no box when the write worked', async () => {
    const { vault, contents } = await signInPage()
    contents.signIn()
    contents.answer('save')
    await vault.flush()
    expect(vault.list()).toHaveLength(1)
    expect(showMessageBox).not.toHaveBeenCalled()
  })
})
