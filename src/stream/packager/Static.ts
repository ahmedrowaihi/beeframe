import { childrenNamed, xmlRootOf } from "beeframe/breaks/Xml"
import { parseManifest, substituteTemplate, type Target, TargetWriter } from "mediabunny"
import { MANIFESTS } from "./Manifest.ts"
import { type ServeOptions, serve } from "./Serve.ts"
import type { Stream } from "./Stream.ts"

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

type Mpd = Extract<ReturnType<typeof parseManifest>, { readonly format: "dash" }>["mpd"]
type Template = NonNullable<Mpd["periods"][number]["adaptationSets"][number]["segmentTemplate"]>

/** ISO/IEC 23009-1 5.3.9.6: each `S` is `@r + 1` segments, numbered on from `@startNumber`; a static MPD repeats none to the wall clock. */
const templatedOf = (path: string, template: Template, values: { readonly bandwidth: number; readonly representationId: string }) => {
  const { initialization, media, startNumber, timeline } = template
  if (media !== null && timeline === null) throw new Error(`${path} times a SegmentTemplate by @duration, which names no segment count.`)
  const links = initialization === null ? [] : [substituteTemplate(initialization, values, "throw")]
  let number = startNumber
  let time = 0
  for (const { d, r, t } of media === null ? [] : timeline!) {
    if (r < 0) throw new Error(`${path} repeats a SegmentTimeline entry to the end of its Period.`)
    if (t !== null) time = t
    for (let each = 0; each <= r; each++) {
      links.push(substituteTemplate(media!, { ...values, number, time }, "throw"))
      number++
      time += d
    }
  }
  return links
}

const dashLinksOf = (path: string, text: string): ReadonlyArray<string> => {
  const parsed = parseManifest(text)
  if (parsed.format !== "dash") throw new Error(`${path} is not an MPD.`)
  if (parsed.mpd.type === "dynamic") throw new Error(`${path} is live: harvest a live stream, then package what it wrote.`)
  return parsed.mpd.periods.flatMap((period) => period.adaptationSets.flatMap((set) => set.representations.flatMap((representation) => {
    const template = representation.segmentTemplate ?? set.segmentTemplate
    if (template !== null) return templatedOf(path, template, { bandwidth: representation.bandwidth, representationId: representation.id })
    const list = representation.segmentList ?? set.segmentList
    if (list === null) return []
    const init = list.initialization?.sourceURL
    return [...(init === undefined || init === null ? [] : [init]), ...list.segments.flatMap(({ media }) => (media === null ? [] : [media]))]
  })))
}

const SMOOTH_MANIFEST = "index.ism/Manifest"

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

const linksOf = (path: string, text: string) => {
  if (path === SMOOTH_MANIFEST) return smoothLinksOf(path, text)
  return path.endsWith(".mpd") ? dashLinksOf(path, text) : hlsLinksOf(path, text)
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
      for (const link of linksOf(path, text)) {
        if (ABSOLUTE.test(link)) continue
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
