import { mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DocumentWriter,
  MAX_WRITE_DELAY_MS,
  WRITE_DEBOUNCE_MS
} from '@main/data/document-writer.js'
import { plainJsonDocumentCodec } from '@main/data/JsonStore.js'

/**
 * When a document is written, and who hears that it was not.
 *
 * The timing is checked by counting `snapshot`, which is asked for at the moment a write is queued: the
 * clock is faked, the disk is not.
 */

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function writer(
  debounceMs?: number
): Promise<{ filePath: string; writer: DocumentWriter; writes: () => number; value: string[] }> {
  const filePath = join(await mkdtemp(join(tmpdir(), 'tessera-writer-')), 'doc.json')
  const value: string[] = []
  let writes = 0
  return {
    filePath,
    value,
    writes: () => writes,
    writer: new DocumentWriter({
      filePath,
      codec: plainJsonDocumentCodec,
      snapshot: () => {
        writes += 1
        return [...value]
      },
      name: 'test',
      ...(debounceMs === undefined ? {} : { debounceMs })
    })
  }
}

describe('DocumentWriter timing', () => {
  it('writes once, after the changes pause', async () => {
    const h = await writer()
    vi.useFakeTimers()
    h.writer.schedule()
    vi.advanceTimersByTime(WRITE_DEBOUNCE_MS - 1)
    h.writer.schedule()
    vi.advanceTimersByTime(WRITE_DEBOUNCE_MS - 1)
    expect(h.writes()).toBe(0)
    vi.advanceTimersByTime(1)
    expect(h.writes()).toBe(1)
    // The deadline went with it: nothing is left to write.
    vi.advanceTimersByTime(MAX_WRITE_DELAY_MS * 2)
    expect(h.writes()).toBe(1)
  })

  it('writes under steady changes, and counts the next wait from the write', async () => {
    const h = await writer()
    vi.useFakeTimers()
    const change = (times: number): void => {
      for (let i = 0; i < times; i += 1) {
        h.writer.schedule()
        vi.advanceTimersByTime(100)
      }
    }
    change(MAX_WRITE_DELAY_MS / 100 - 1)
    expect(h.writes()).toBe(0)
    change(1)
    expect(h.writes()).toBe(1)
    change(MAX_WRITE_DELAY_MS / 100 - 1)
    expect(h.writes()).toBe(1)
    change(1)
    expect(h.writes()).toBe(2)
  })

  it('never writes sooner than a longer debounce asks for', async () => {
    const h = await writer(60_000)
    vi.useFakeTimers()
    h.writer.schedule()
    vi.advanceTimersByTime(59_999)
    expect(h.writes()).toBe(0)
    vi.advanceTimersByTime(1)
    expect(h.writes()).toBe(1)
  })

  it('writes on every change without a debounce', async () => {
    const h = await writer(0)
    h.writer.schedule()
    h.writer.schedule()
    expect(h.writes()).toBe(2)
    await h.writer.whenIdle()
  })

  it('forgets a scheduled write when cancelled, both timers of it', async () => {
    const h = await writer()
    vi.useFakeTimers()
    h.writer.schedule()
    h.writer.cancel()
    vi.advanceTimersByTime(MAX_WRITE_DELAY_MS * 2)
    expect(h.writes()).toBe(0)
  })
})

describe('DocumentWriter failures', () => {
  it('rejects the write that failed and lets the next one through', async () => {
    const h = await writer()
    // A directory in the way: a rename onto it fails on every platform, and as root too.
    await mkdir(h.filePath)
    h.value.push('a')
    h.writer.schedule()

    const failing = h.writer.flush()
    const alsoFailing = h.writer.flush()
    await expect(failing).rejects.toThrow()
    await expect(alsoFailing).rejects.toThrow()
    expect(h.writer.failed).toBe(true)

    await rmdir(h.filePath)
    await h.writer.flush()
    expect(h.writer.failed).toBe(false)
    expect(JSON.parse(await readFile(h.filePath, 'utf8'))).toEqual(['a'])
  })

  it('logs a scheduled write that failed, under the store’s name, and rejects nobody', async () => {
    const h = await writer(0)
    await mkdir(h.filePath)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      h.writer.schedule()
      await h.writer.whenIdle()
      await new Promise((resolve) => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', unhandled)
    }
    expect(unhandled).not.toHaveBeenCalled()
    expect(h.writer.failed).toBe(true)
    expect(console.error).toHaveBeenCalledWith(
      `[test] write to ${h.filePath} failed:`,
      expect.anything()
    )
  })

  it('does not call a change missing that an earlier write carried', async () => {
    const h = await writer()
    h.writer.schedule()
    await h.writer.flush()
    await rm(h.filePath)
    await mkdir(h.filePath)
    await expect(h.writer.flush()).rejects.toThrow()
    expect(h.writer.failed).toBe(false)
    h.writer.schedule()
    await expect(h.writer.flush()).rejects.toThrow()
    expect(h.writer.failed).toBe(true)
  })

  it('still misses a change made while a write was on its way', async () => {
    const h = await writer()
    h.writer.schedule()
    const first = h.writer.flush()
    h.writer.schedule()
    await first
    await rm(h.filePath)
    await mkdir(h.filePath)
    await expect(h.writer.flush()).rejects.toThrow()
    expect(h.writer.failed).toBe(true)
  })

  it('hands a failed task to its caller only', async () => {
    const h = await writer()
    await expect(h.writer.enqueue(() => Promise.reject(new Error('mine')))).rejects.toThrow('mine')
    await expect(h.writer.whenIdle()).resolves.toBeUndefined()
    expect(h.writer.failed).toBe(false)
  })
})
