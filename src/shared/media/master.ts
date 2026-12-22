import type { HlsPlaylist } from './hls.js'
import type { MediaVariant } from './model.js'

/**
 * What a master playlist offers, as the qualities a user picks from.
 *
 * Shared by the two readers of a master playlist: the registry, which lists the qualities in the
 * panel, and the downloader, which picks one itself when nobody opened that list. Two copies would
 * be two opinions on which variant carries sound.
 */
export function variantsOfMaster(
  playlist: Extract<HlsPlaylist, { kind: 'master' }>
): MediaVariant[] {
  const streams = playlist.variants.map((stream, index) => ({
    id: `v${index}`,
    url: stream.url,
    // The `AUDIO` attribute is the whole verdict on whether this can be
    // downloaded: it says the audio lives in a separate rendition.
    track: stream.audioGroupId === null ? ('muxed' as const) : ('video' as const),
    // `BANDWIDTH` is mandatory and is the peak rate; `AVERAGE-BANDWIDTH` is
    // optional. Preferring the mandatory one and falling back keeps a number in
    // front of the user for playlists that omit either.
    bandwidthBitsPerSecond: stream.bandwidthBitsPerSecond ?? stream.averageBandwidthBitsPerSecond,
    width: stream.width,
    height: stream.height,
    codecs: stream.codecs,
    // Not knowable from a master playlist; the media playlist decides it.
    container: 'unknown' as const,
    language: null,
    name: null
  }))

  /*
    Audio renditions are offered as their own qualities, and that is not a
    consolation prize.

    An alternative-audio playlist is self-contained, so it is one of the few things
    on a page with separate tracks that *can* be downloaded to a complete file. A
    user who wants the German commentary track, or the audio of a talk, gets it —
    while the video variants beside it are refused with a reason.
  */
  const audio = playlist.renditions
    .filter((rendition) => rendition.type === 'AUDIO')
    .map((rendition, index) => ({
      id: `a${index}`,
      url: rendition.url,
      track: 'audio' as const,
      bandwidthBitsPerSecond: null,
      width: null,
      height: null,
      codecs: null,
      container: 'unknown' as const,
      language: rendition.language,
      name: rendition.name
    }))

  return [...streams, ...audio]
}
