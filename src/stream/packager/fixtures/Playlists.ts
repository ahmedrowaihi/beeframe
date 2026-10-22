import type { SegmentIndex } from "../Engine.ts"
import { hlsMediaOf, type MediaPlaylistOptions, SERVE_NAMING } from "../Manifest.ts"
import { AD_MARKERS } from "../Markers.ts"

/** Rendition `id`'s VOD media playlist with every option plain, `more` overriding any. */
export const mediaOf = (index: SegmentIndex, id: string, more: Partial<MediaPlaylistOptions> = {}) =>
  hlsMediaOf(index, index.renditions.find((each) => each.id === id)!, { segments: "cmaf", protection: undefined, live: undefined, partial: undefined, naming: SERVE_NAMING, file: undefined, epoch: undefined, targetDuration: undefined, markers: AD_MARKERS, reports: [], start: null, ...more })
