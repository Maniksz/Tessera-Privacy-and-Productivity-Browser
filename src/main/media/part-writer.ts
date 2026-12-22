import type { FileHandle } from 'node:fs/promises'
import type { PlannedSegment } from '@shared/media/plan.js'
import { messageOf } from './fetch.js'

/**
 * One part of a download, from response to disk: what counts as the bytes that were asked for, and
 * where they go. `MediaDownloader` decides which part comes next and whether to ask again.
 */

/** The disk refused bytes that had arrived. Kept apart from the network: asking again cannot help. */
export class DiskError extends Error {}

/** The download is past its ceiling. */
export class CeilingError extends Error {}

/** The server answered, and what it answered cannot become this part however often it is asked. */
export class WrongBytesError extends Error {}

/** What is known about a part between two attempts at it. */
export interface PartProgress {
  /** Where the part begins in the file. */
  readonly start: number
  /** Bytes of it on disk. */
  written: number
  /**
   * The strong `ETag` of the response they came from, or null when there is none to continue by.
   *
   * Without one a continuation could join two versions of a file, so the part starts over instead.
   */
  etag: string | null
}

/** The headers that ask for what is still missing. */
export function rangeHeaders(
  part: PlannedSegment,
  progress: PartProgress
): Readonly<Record<string, string>> {
  const range = part.byteRange
  if (range !== null) {
    // HTTP ranges are inclusive at both ends, so the last byte is one less than
    // offset+length. Getting that wrong shifts every subsequent byte, and
    // nothing reports it — the file simply does not play.
    return { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` }
  }
  if (progress.etag === null || progress.written === 0) return {}
  return { Range: `bytes=${progress.written}-`, 'If-Range': progress.etag }
}

/**
 * Whether asking again may get a different answer: overload, a timeout, a gateway without its
 * backend. A `403` or a `404` is an answer.
 */
export function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

function strongEtagOf(response: Response): string | null {
  const etag = response.headers.get('etag')
  // A compressed body arrives unpacked, so its offsets on disk are not the server's.
  if (etag === null || !etag.startsWith('"') || response.headers.has('content-encoding'))
    return null
  return etag
}

/**
 * Settles where a response's bytes go, before any is written.
 *
 * A continuation the server honoured is a `206` that starts where the file ends. Everything else that
 * is a success is the part from its beginning, so what an earlier attempt left is cut off first.
 */
async function positionFor(
  response: Response,
  part: PlannedSegment,
  progress: PartProgress,
  handle: FileHandle
): Promise<void> {
  if (part.byteRange !== null) {
    // A server that ignores `Range` sends the whole file, which only starts with the first range.
    if (response.status !== 206 && part.byteRange.offset !== 0) {
      throw new WrongBytesError(`the server ignored the range for ${part.url}`)
    }
  } else if (response.status === 206) {
    const range = response.headers.get('content-range') ?? ''
    if (!range.startsWith(`bytes ${progress.written}-`)) {
      throw new WrongBytesError(`asked for byte ${progress.written}, got "${range}"`)
    }
    return
  }
  progress.etag = strongEtagOf(response)
  if (progress.written === 0) return
  progress.written = 0
  try {
    await handle.truncate(progress.start)
  } catch (error) {
    throw new DiskError(messageOf(error))
  }
}

async function writeAll(handle: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  let done = 0
  try {
    // A write may take fewer bytes than it was given, and says so only in its result.
    while (done < chunk.byteLength) {
      const { bytesWritten } = await handle.write(
        chunk,
        done,
        chunk.byteLength - done,
        position + done
      )
      done += bytesWritten
    }
  } catch (error) {
    throw new DiskError(messageOf(error))
  }
}

export interface PartWrite {
  readonly response: Response
  readonly part: PlannedSegment
  readonly progress: PartProgress
  readonly handle: FileHandle
  readonly maxBytes: number
  /** After every chunk that reached the disk. */
  readonly onWritten: () => void
}

/**
 * Streams a response into its place in the file. Throws when it ends early or is the wrong bytes;
 * `progress` then says how much of it is there.
 *
 * A reader loop rather than `arrayBuffer()`, because a progressive download is routinely larger than
 * it would be wise to hold in memory.
 */
export async function writePart(write: PartWrite): Promise<void> {
  const { response, part, progress, handle } = write
  await positionFor(response, part, progress, handle)
  const expected = part.byteRange?.length ?? null

  // Annotated rather than inferred: `Response.body` is declared as a bare
  // `ReadableStream`, whose element type defaults to `any`, and an `any` chunk
  // would flow straight into the file handle unchecked.
  const body: ReadableStream<Uint8Array> | null = response.body
  const reader = body?.getReader()
  try {
    while (reader !== undefined) {
      const chunk = await reader.read()
      if (chunk.done) break
      const size = progress.written + chunk.value.byteLength
      if (expected !== null && size > expected) {
        throw new WrongBytesError(`more than the ${expected} bytes asked for from ${part.url}`)
      }
      if (progress.start + size > write.maxBytes) {
        throw new CeilingError(`${progress.start + size} bytes, ceiling is ${write.maxBytes}`)
      }
      await writeAll(handle, chunk.value, progress.start + progress.written)
      progress.written = size
      write.onWritten()
    }
  } catch (error) {
    // Whatever is still arriving is not wanted. Its own failure would hide this one.
    void reader?.cancel().catch(() => undefined)
    throw error
  }
  if (expected !== null && progress.written !== expected) {
    throw new WrongBytesError(`${progress.written} of ${expected} bytes from ${part.url}`)
  }
}
