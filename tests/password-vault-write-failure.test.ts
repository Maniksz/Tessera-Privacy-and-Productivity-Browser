import { mkdir, mkdtemp, readdir, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SafeStorageLike } from '@main/crypto/local-data-key.js'
import { newVaultKey, wrapVaultKey, writeVaultKeyFile } from '@main/crypto/vault-key.js'
import type * as VaultCodec from '@main/passwords/vault-codec.js'
import { PasswordVault } from '@main/passwords/PasswordVault.js'
import { RESET_VAULT_CONFIRMATION } from '@shared/passwords/vault.js'

/**
 * The vault on a disk that refuses the write.
 *
 * Two promises pull against each other here: a flush must say that it failed, and a lock must drop
 * the key whatever the disk does. Separate from `password-vault.test.ts` because the second one can
 * only be checked on the live key buffer, which this file reads where the vault hands it to the codec.
 */

const { keys } = vi.hoisted(() => ({ keys: [] as Uint8Array[] }))
vi.mock('@main/passwords/vault-codec.js', async (load) => {
  const original = await load<typeof VaultCodec>()
  return {
    ...original,
    createVaultDocumentCodec: (
      options: Parameters<typeof original.createVaultDocumentCodec>[0]
    ): ReturnType<typeof original.createVaultDocumentCodec> => {
      keys.push(options.vaultKey)
      return original.createVaultDocumentCodec(options)
    }
  }
})

const SITE = 'https://example.com/login'
const MASTER = 'a-master-password'

const safeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (plainText) => Buffer.from(plainText, 'utf8'),
  decryptString: (encrypted) => encrypted.toString('utf8')
}

interface Fixture {
  readonly vault: PasswordVault
  readonly dir: string
  readonly documentPath: string
  /** The key the open vault holds, as the live buffer. */
  readonly key: Uint8Array
}

/** An open vault behind a master password. Nothing is written until a flush or a lock asks. */
async function openVault(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'tessera-vault-fail-'))
  const keyFilePath = join(dir, 'passwords.key')
  const documentPath = join(dir, 'passwords.json')
  await writeVaultKeyFile(
    keyFilePath,
    await wrapVaultKey({
      key: newVaultKey(),
      safeStorage,
      masterPassword: MASTER,
      cost: { n: 1024, r: 8, p: 1 }
    })
  )
  let created = 0
  const vault = await PasswordVault.open({
    keyFilePath,
    documentPath,
    safeStorage,
    previousCodec: null,
    idleSweepMs: 0,
    debounceMs: 60_000,
    generateId: () => `pw-${(created += 1)}`
  })
  expect(await vault.unlock(MASTER)).toBe('unlocked')
  return { vault, dir, documentPath, key: keys.at(-1)! }
}

function save(vault: PasswordVault, username: string): void {
  expect(vault.create({ url: SITE, username, password: 'secret' })).toBe('created')
}

const zeroed = (key: Uint8Array): boolean => key.every((byte) => byte === 0)

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a vault whose write fails', () => {
  it('rejects the flush and says so in the status, until a write gets through', async () => {
    const { vault, documentPath } = await openVault()
    await mkdir(documentPath)
    save(vault, 'alice')
    expect(vault.status().notWritten).toBeUndefined()

    await expect(vault.flush()).rejects.toThrow()
    expect(vault.status().notWritten).toBe(true)

    await rmdir(documentPath)
    await vault.flush()
    expect(vault.status().notWritten).toBeUndefined()
    await vault.lock()
    expect(await vault.unlock(MASTER)).toBe('unlocked')
    expect(vault.list().map((entry) => entry.username)).toEqual(['alice'])
  })

  it('locks all the same: the key is zeroed, the listeners run, the lock does not reject', async () => {
    const { vault, documentPath, key } = await openVault()
    const locked = vi.fn()
    vault.onLock(locked)
    await mkdir(documentPath)
    save(vault, 'alice')
    expect(zeroed(key)).toBe(false)

    await expect(vault.lock()).resolves.toBeUndefined()

    expect(zeroed(key)).toBe(true)
    expect(locked).toHaveBeenCalledTimes(1)
    expect(vault.status()).toMatchObject({ unlocked: false, notWritten: true })
  })

  it('does not call anything lost when there was no change to write', async () => {
    const { vault, documentPath, key } = await openVault()
    await mkdir(documentPath)
    await vault.lock()
    expect(zeroed(key)).toBe(true)
    expect(vault.status().notWritten).toBeUndefined()
  })

  it('rejects a flush that waited for the failing lock, as a quit does', async () => {
    const { vault, documentPath } = await openVault()
    await mkdir(documentPath)
    save(vault, 'alice')

    void vault.lock()
    await expect(vault.flush()).rejects.toThrow()
  })

  it('does not lose the failure to a second lock, which has nothing to write itself', async () => {
    const { vault, documentPath, key } = await openVault()
    await mkdir(documentPath)
    save(vault, 'alice')

    void vault.lock()
    const second = vault.lock()
    await expect(vault.flush()).rejects.toThrow()
    await second
    expect(zeroed(key)).toBe(true)
    // The lock is over and the changes are gone: there is nothing left that a flush could still write.
    await expect(vault.flush()).resolves.toBeUndefined()
  })

  it('opens and writes again after a failed lock, and forgets the failure', async () => {
    const { vault, documentPath } = await openVault()
    await mkdir(documentPath)
    save(vault, 'lost')
    await vault.lock()
    await rmdir(documentPath)

    expect(await vault.unlock(MASTER)).toBe('unlocked')
    expect(vault.status().notWritten).toBeUndefined()
    expect(vault.list()).toEqual([])
    save(vault, 'bob')
    await vault.lock()
    expect(await vault.unlock(MASTER)).toBe('unlocked')
    expect(vault.list().map((entry) => entry.username)).toEqual(['bob'])
  })

  it('forgets the failure with the vault it was about', async () => {
    const { vault, documentPath } = await openVault()
    await mkdir(documentPath)
    save(vault, 'alice')
    await vault.lock()
    await rmdir(documentPath)

    expect(await vault.resetVault(RESET_VAULT_CONFIRMATION)).toBe(true)
    expect(vault.status().notWritten).toBeUndefined()
  })

  it('keeps no copy of a document that is not the current one', async () => {
    const { vault, documentPath } = await openVault()
    const keep = await mkdtemp(join(tmpdir(), 'tessera-vault-keep-'))
    await mkdir(documentPath)
    save(vault, 'alice')

    await expect(vault.copyTo(keep)).rejects.toThrow()
    expect(await readdir(keep)).toEqual([])
  })
})
