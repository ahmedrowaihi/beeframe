import { childrenNamed, xmlRootOf } from "beeframe/breaks/Xml"
import { parseManifest, type Target, TargetWriter } from "mediabunny"
import { MANIFESTS } from "./Manifest.ts"
import { type ServeOptions, serve } from "./Serve.ts"
import { SMOOTH_MANIFEST } from "./Smooth.ts"
import type { Stream } from "./Stream.ts"
import { addressedUrlsOf } from "./Upstream.ts"

/** What `packageStatic` writes: one finished stream, the presentations it is written as, and where each file goes. */
export interface StaticOptions extends Omit<ServeOptions, "streamOf"> {
  readonly name: string
  readonly stream: Stream
  /** `mss` is the stream's MSS presentation, `index.ism/Manifest` and each fragment it names. */
  readonly manifests: ReadonlyArray<keyof typeof MANIFESTS | "mss">
  /** The `Target` the file at `path` under the stream (`master.m3u8`, `v0/1.m4s`) is written to. */
  readonly targetOf: (path: string) => Target
}

const ABSOLUTE = /^([a-z][a-z0-9+.-]*:|\/)/i

const hlsLinksOf = (path: string, text: string): ReadonlyArray<string> => {
  if (text.includes("#EXT-X-TARGETDURATION") && !text.includes("#EXT-X-ENDLIST")) throw new Error(`${path} is live: harvest a live stream, then package what it wrote.`)
  return text.split(/\r?\n/).flatMap((line) => {
    if (line === "") return []
    if (!line.startsWith("#")) return [line]
    if (/^#EXT-X-(SESSION-)?KEY:/.test(line)) return []
    return [...line.matchAll(/\bURI="([^"]*)"/g)].map(([, uri]) => uri!)
  })
}

const dashLinksOf = (url: string, path: string, text: string): ReadonlyArray<string> => {
  const parsed = parseManifest(text)
  if (parsed.format !== "dash") throw new Error(`${path} is not an MPD.`)
  if (parsed.mpd.type === "dynamic") throw new Error(`${path} is live: harvest a live stream, then package what it wrote.`)
  return addressedUrlsOf(url, parsed.mpd)
}

/** MS-SSTR 2.2.2.6: each `c` is `@r` chunks (one when absent) of `@d` ticks, from its `@t` or where the one before ends. */
const smoothLinksOf = (path: string, text: string): ReadonlyArray<string> => {
  const root = xmlRootOf(text)
  if (!root.ok) throw new Error(`${path} is not an MSS manifest: ${root.error}`)
  if (root.value.getAttribute("IsLive") === "TRUE") throw new Error(`${path} is live: harvest a live stream, then package what it wrote.`)
  return childrenNamed(root.value, "StreamIndex").flatMap((index) => {
    const url = index.getAttribute("Url") ?? ""
    const starts: Array<number> = []
    let time = 0
    for (const chunk of childrenNamed(index, "c")) {
      const t = chunk.getAttribute("t")
      if (t !== null) time = Number(t)
      for (let each = 0; each < Number(chunk.getAttribute("r") ?? 1); each++) {
        starts.push(time)
        time += Number(chunk.getAttribute("d"))
      }
    }
    return childrenNamed(index, "QualityLevel").flatMap((level) => starts.map((start) =>
      url.replace("{bitrate}", level.getAttribute("Bitrate") ?? "").replace("{start time}", String(start))))
  })
}

const linksOf = (url: string, path: string, text: string) => {
  if (path === SMOOTH_MANIFEST) return smoothLinksOf(path, text)
  return path.endsWith(".mpd") ? dashLinksOf(url, path, text) : hlsLinksOf(path, text)
}

const ROOT = "http://static.invalid/"

/**
 * Package a finished stream to storage, as MediaConvert's HLS, DASH and CMAF output groups and MediaPackage's VOD
 * packaging do: every file its HLS, DASH and MSS presentations name — masters, media and I-frame playlists, the MPD, inits,
 * segments, subtitles, trick-play sheets and MSS fragments — written to the `Target` `targetOf` returns for its path. Each file is
 * what `serve` answers for that path, the documents' links relative, so the files served from one directory are the
 * stream. A link outside the stream (a key URI, an ad, a steering server) is not written. Resolves to the paths
 * written, in the order they were; rejects on a live stream, or on any path the origin refuses.
 */
export const packageStatic = async (options: StaticOptions): Promise<ReadonlyArray<string>> => {
  const { manifests, name, stream, targetOf } = options
  const origin = serve({ ...options, streamOf: (requested) => (requested.name === name ? stream : undefined) })
  const under = `${ROOT}${encodeURIComponent(name)}/`
  const pending: Array<string> = manifests.map((format) => (format === "mss" ? SMOOTH_MANIFEST : MANIFESTS[format]))
  const seen = new Set(pending)
  const written: Array<string> = []
  try {
    for (let path = pending.shift(); path !== undefined; path = pending.shift()) {
      const response = await origin.fetch(new Request(`${under}${path}`))
      if (response.status !== 200) throw new Error(`${name}/${path}: ${response.status} ${await response.text()}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      const writer = new TargetWriter(targetOf(path))
      writer.write(bytes)
      await writer.close()
      written.push(path)
      const text = path.endsWith(".m3u8") || path.endsWith(".mpd") || path === SMOOTH_MANIFEST ? new TextDecoder().decode(bytes) : undefined
      if (text === undefined) continue
      for (const link of linksOf(`${under}${path}`, path, text)) {
        if (ABSOLUTE.test(link) && !link.startsWith(under)) continue
        const url = new URL(link, `${under}${path}`)
        const linked = url.href.startsWith(under) && url.search === "" ? decodeURI(url.pathname.slice(new URL(under).pathname.length)) : undefined
        if (linked === undefined) throw new Error(`${name}/${path} links ${link}, outside the stream.`)
        if (!seen.has(linked)) {
          seen.add(linked)
          pending.push(linked)
        }
      }
    }
    return written
  } finally {
    await origin.close()
  }
}
