import type { Placed } from "beeframe/breaks/HlsStitch"

/** What follows a run's prefix for a spliced break's ad slots. */
export const AD_PATH = "~ad/"

/** What follows a run's prefix for a file of a stitch's ad asset, as `AD_PATH` is for a spliced break's slots. */
export const INTERSTITIAL_PATH = "~interstitial/"

/** The file an interstitial's `X-ASSET-LIST` names, under a stitch's own `INTERSTITIAL_PATH`. */
export const ASSET_LIST = "assets.json"

/** Where an HLS break's ad file `tail` is served, spliced into the media playlist keyed `playlistKey`. */
export const hlsAdPathOf = (breakId: string, playlistKey: string, tail: string) => `${AD_PATH}${breakId}/${playlistKey}/${tail}`

/** The key of the media playlist a path under `hlsAdPathOf` was spliced into. */
export const hlsAdPlaylistKeyOf = (path: string) => path.slice(AD_PATH.length).split("/")[1]

/** Where under a prefix a DASH break's ad files for clip stream `stream` are served, the `baseOf` a stitcher under `AD_PATH` states. */
export const dashAdPathOf = (breakId: string, stream: number) => `${AD_PATH}${breakId}/${stream}/`

const DASH_AD = new RegExp(`^${AD_PATH}([^/]+)/(\\d+)/([^/]+)$`)

/** The break, clip stream and file a path under `dashAdPathOf` names, or `null`. */
export const dashAdOf = (path: string): { readonly breakId: string; readonly stream: number; readonly file: string } | null => {
  const [, breakId, stream, file] = DASH_AD.exec(path) ?? []
  return file === undefined ? null : { breakId: breakId!, stream: Number(stream), file }
}

/** The file a placed ad file is named by within its break: the clip's init, or its slot at the replaced segment's `msn`. */
export const adFileOf = ({ clip, msn, stream }: Pick<Placed, "clip" | "msn" | "stream">) =>
  msn === null ? `init-${stream}-${clip}.m4s` : `segment-${stream}-${clip}-${msn}.m4s`
