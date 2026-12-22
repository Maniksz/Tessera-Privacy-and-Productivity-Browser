import type { FileHandle } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { DiskError, writePart, type PartProgress } from '@main/media/part-writer.js'

/**
 * What the disk can do to a part. The network's half is in `media-downloader.test.ts`, over real
 * files; a full disk and a short write cannot be had from one.
 */

const PART = { url: 'https://example.com/clip.mp4', byteRange: null }

function write(handle: Partial<FileHandle>, progress: PartProgress): Promise<void> {
  return writePart({
    response: new Response(new Uint8Array([1, 2, 3, 4, 5])),
    part: PART,
    progress,
    handle: handle as FileHandle,
    maxBytes: 100,
    onWritten: () => undefined
  })
}

describe('writing a part to disk', () => {
  it('finishes a chunk the disk took only some of', async () => {
    const file: number[] = []
    const handle = {
      write: (chunk: Uint8Array, offset: number, length: number, position: number) => {
        const taken = Math.min(2, length)
        for (let index = 0; index < taken; index += 1)
          file[position + index] = chunk[offset + index]!
        return Promise.resolve({ bytesWritten: taken, buffer: chunk })
      }
    } as unknown as FileHandle
    await write(handle, { start: 0, written: 0, etag: null })
    expect(file).toEqual([1, 2, 3, 4, 5])
  })

  it('names a full disk as one', async () => {
    const handle = { write: () => Promise.reject(new Error('ENOSPC')) } as unknown as FileHandle
    const failed = write(handle, { start: 0, written: 0, etag: null })
    await expect(failed).rejects.toBeInstanceOf(DiskError)
    await expect(failed).rejects.toThrow('ENOSPC')
  })

  it('names a disk that will not give back what a first attempt wrote', async () => {
    const handle = { truncate: () => Promise.reject(new Error('EIO')) } as unknown as FileHandle
    await expect(write(handle, { start: 0, written: 3, etag: null })).rejects.toBeInstanceOf(
      DiskError
    )
  })
})
