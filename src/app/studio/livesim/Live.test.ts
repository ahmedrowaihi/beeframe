import { join } from "node:path"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { describe, expect, it } from "vitest"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input, iterateIsobmffBoxes, parseHlsPlaylist, parseISODuration } from "mediabunny"
import { bundleOf as packaged } from "./Package.ts"
import { type Bundle, BUNDLE_EPOCH } from "./Bundle.ts"
import { liveAt, liveReadAt, partsOf, segmentStartOf, withBoxesBeforeMoof } from "./Live.ts"
import { emsgOf } from "beeframe/scte35/Emsg"
import { StreamSpec } from "beeframe/spec/media/Spec"

/** The repository root, injected by vitest.config.ts, so a run started anywhere resolves the same asset. */
const asset = (name: string) => join(process.env.REPOSITORY_ROOT!, "assets", name)

const END = BUNDLE_EPOCH + 3601.3

const built = new Map<string, Promise<Bundle>>()

/** What `testCoreOf` serves: `assets/long.mp4` packaged once per rendition, without encoding. */
const build = (input: Encoded<typeof StreamSpec>) => {
  const stream = decodeOrThrow(StreamSpec, input)
  const key = JSON.stringify(stream)
  const bundle = built.get(key) ?? packaged(stream, stream.renditions.map(() => asset("long.mp4")), new AbortController().signal)
  built.set(key, bundle)
  return bundle
}

const bundleOf = (live: Encoded<typeof StreamSpec>["live"]) => build(live === undefined ? {} : { live })

const opensOnKeyFrame = async (bytes: Uint8Array, init: Uint8Array) => {
  using initInput = new Input({ source: new BufferSource(init), formats: ALL_FORMATS })
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS, initInput })
  return (await new EncodedPacketSink((await input.getPrimaryVideoTrack())!).getFirstPacket())?.type === "key"
}

const playlistsOf = (manifests: ReadonlyMap<string, string>) => [...manifests].filter(([name]) => name.startsWith("playlist-"))

/** Each listed segment's epoch seconds and duration, as its EXT-X-PROGRAM-DATE-TIME and EXTINF state them. */
const listedIn = (playlist: string) => {
  const parsed = parseHlsPlaylist(playlist)
  return parsed.kind === "media" ? parsed.segments.map(({ duration, programDateTime }) => ({ start: programDateTime! / 1000, duration })) : []
}

/**
 * The packager's listing of a live source (beeframe/http's `listedWindowOf` and `inWindow`): every playlist lists the
 * segments that overlap `seconds` back from one edge, the newest whole segment of any rendition, and no other.
 */
const expectListedBack = (manifests: ReadonlyMap<string, string>, seconds: number) => {
  const listed = playlistsOf(manifests).map(([, playlist]) => listedIn(playlist))
  const edge = Math.max(...listed.map((each) => each.at(-1)!.start + each.at(-1)!.duration))
  for (const each of listed) {
    expect(each[0]!.start + each[0]!.duration).toBeGreaterThan(edge - seconds)
    expect(each[0]!.start).toBeLessThanOrEqual(edge - seconds + 1e-3)
  }
}

const videoPlaylistsOf = (bundle: Bundle, manifests: ReadonlyMap<string, string>) => {
  const video = new Set(bundle.index.renditions.filter(({ kind }) => kind === "video").map(({ id }) => `playlist-${id}.m3u8`))
  return playlistsOf(manifests).filter(([name]) => video.has(name))
}

const box = (type: string, body: Array<number>) => [0, 0, 0, 8 + body.length, ...new TextEncoder().encode(type), ...body]

describe("a bundle with nothing to time a live stream by", () => {
  it("throws rather than running a live clock over no segments", () => {
    const master = { bytes: new TextEncoder().encode("#EXTM3U\n#EXT-X-INDEPENDENT-SEGMENTS\n"), etag: "master" }
    const hollow: Bundle = { files: new Map([["master.m3u8", master]]), parts: new Map(), clearKeys: {}, cadence: { segmentSeconds: 2, partSeconds: null }, index: { stream: "bundle", renditions: [] }, protection: undefined, subtitles: undefined }
    expect(() => liveReadAt(hollow, BUNDLE_EPOCH + 60, { lowLatency: false, window: 5, endsAt: BUNDLE_EPOCH + 60 })).toThrow("no media playlist with a segment")
  })
})

describe("withBoxesBeforeMoof", () => {

  it("goes before the first moof, and a sidx ahead of it references the moof where it moved", () => {
    const sidx = box("sidx", [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0x5f, 0x90, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0])
    const segment = Uint8Array.from([...box("styp", [0x6d, 0x73, 0x64, 0x68]), ...sidx, ...box("moof", []), ...box("mdat", [1, 2, 3, 4])])
    const emsg = emsgOf({ scheme: "urn:scte:scte35:2013:bin", id: 7, presentation: 3600.5, duration: 20, message: Uint8Array.of(0xfc, 0x30, 1) }, 48_000)
    const out = withBoxesBeforeMoof(segment, [emsg])
    expect([...iterateIsobmffBoxes(out)].map(({ type }) => type)).toEqual(["styp", "sidx", "emsg", "moof", "mdat"])
    expect(new DataView(out.buffer).getUint32(12 + 8 + 16), "sidx first_offset").toBe(emsg.length)
    expect(out.subarray(out.length - 20)).toEqual(segment.subarray(segment.length - 20))
    expect(withBoxesBeforeMoof(Uint8Array.from(box("mdat", [])), [emsg])).toEqual(Uint8Array.from(box("mdat", [])))
  })
})

describe("EXT-X-PROGRAM-DATE-TIME on generated HLS", { timeout: 120_000 }, () => {
  const datesOf = (playlist: string) => {
    const parsed = parseHlsPlaylist(playlist)
    return parsed.kind === "media" ? parsed.segments.map(({ programDateTime, uri }) => [uri, programDateTime] as const) : []
  }

  it("RFC 8216bis 4.4.4.6: every live segment is dated on the MPD's clock, the same across renditions and reloads", async () => {
    const bundle = await build({ renditions: ["360p", "720p"], live: {} })
    const [first, later] = [END, END + 7].map((now) => liveAt(bundle, now, { lowLatency: false, window: 6, endsAt: null }))
    const master = parseHlsPlaylist(first!.manifests.get("master.m3u8")!)
    const video = master.kind === "master" ? master.variants.map(({ uri }) => uri) : []
    expect(video).toHaveLength(2)
    const dated = video.map((name) => datesOf(first!.manifests.get(name)!))
    expect(dated[0]!.map(([, date]) => date)).toEqual(dated[1]!.map(([, date]) => date))
    for (const [uri, date] of dated[0]!) {
      const [, id, msn] = /segment-(\d+)-(\d+)/.exec(uri)!
      expect(date).toBe(Math.round((BUNDLE_EPOCH + segmentStartOf(bundle, id!, Number(msn), true)!) * 1000))
    }
    const again = new Map(datesOf(later!.manifests.get(video[0]!)!))
    const shared = dated[0]!.filter(([uri]) => again.has(uri))
    expect(shared.length).toBeGreaterThan(0)
    for (const [uri, date] of shared) expect(again.get(uri)).toBe(date)
  })

  it("VOD media playlists date their first segment at the live clock's epoch, and only it", async () => {
    const bundle = await build({})
    const name = [...bundle.files.keys()].find((file) => /^playlist-\d+\.m3u8$/.test(file))!
    const served = new TextDecoder().decode(bundle.files.get(name)!.bytes)
    expect(served.match(/#EXT-X-PROGRAM-DATE-TIME:.*/g)).toEqual([`#EXT-X-PROGRAM-DATE-TIME:${new Date(BUNDLE_EPOCH * 1000).toISOString()}`])
    expect(served.indexOf("#EXT-X-PROGRAM-DATE-TIME")).toBeLessThan(served.indexOf("#EXTINF"))
  })
})

describe("live stream shape", { timeout: 120_000 }, () => {
  const extinfsIn = (playlist: string) => playlist.match(/#EXTINF/g)?.length ?? 0

  it("window 8 lists 16 s back from the edge in every media playlist, 8 video segments, and 8 segments of timeShiftBufferDepth", async () => {
    const bundle = await bundleOf({})
    const instant = liveAt(bundle, END, { lowLatency: false, window: 8, endsAt: null })
    expect(playlistsOf(instant.manifests).length).toBeGreaterThan(1)
    expectListedBack(instant.manifests, 16)
    const video = videoPlaylistsOf(bundle, instant.manifests)
    expect(video.length).toBeGreaterThan(0)
    for (const [, playlist] of video) expect(extinfsIn(playlist)).toBe(8)
    expect(parseISODuration(/timeShiftBufferDepth="([^"]+)"/.exec(instant.manifests.get("master.mpd")!)![1]!)).toBeCloseTo(16, 2)
  })

  it("the window does not reach back before the stream began", async () => {
    const bundle = await bundleOf({})
    const instant = liveAt(bundle, BUNDLE_EPOCH + 6, { lowLatency: false, window: 5, endsAt: null })
    for (const [, playlist] of videoPlaylistsOf(bundle, instant.manifests)) {
      expect(playlist.split("\n").filter((line) => line.startsWith("segment-")).map((uri) => Number(/-(\d+)\.m4s$/.exec(uri)![1]))).toEqual([0, 1, 2])
    }
  })

  it("two windows on one bundle at one instant are two playlists", async () => {
    const bundle = await bundleOf({})
    const [six, three, again] = [6, 3, 6].map((window) => liveAt(bundle, END + 0.2, { lowLatency: false, window, endsAt: null }).manifests)
    const [name] = videoPlaylistsOf(bundle, six!)[0]!
    expect([extinfsIn(six!.get(name)!), extinfsIn(three!.get(name)!)]).toEqual([6, 3])
    expect(again!.get(name)).toBe(six!.get(name))
    expect(liveReadAt(bundle, END, { lowLatency: false, window: 3, endsAt: END }).ending!.playlists.get(name)!.last).toBe(liveReadAt(bundle, END, { lowLatency: false, window: 6, endsAt: END }).ending!.playlists.get(name)!.last)
  })

  it("segment 6 with 1 s parts: PART-HOLD-BACK is three part targets, and the MPD keeps DASH-IF LL 9.X.4.5 (5a) and (7a)", async () => {
    const bundle = await build({ segmentSeconds: 6, live: { lowLatency: true, partSeconds: 1 } })
    const instant = liveAt(bundle, END, { lowLatency: true, window: 6, endsAt: null })
    for (const [, playlist] of playlistsOf(instant.manifests)) {
      expect(playlist).toContain("#EXT-X-TARGETDURATION:6")
      expect(playlist).toContain("#EXT-X-PART-INF:PART-TARGET=1.000")
      expect(Number(/PART-HOLD-BACK=([\d.]+)/.exec(playlist)![1])).toBeGreaterThanOrEqual(3)
    }
    const mpd = instant.manifests.get("master.mpd")!
    const target = Number(/<Latency target="(\d+)"/.exec(mpd)![1]) / 1000
    const templates = [...mpd.matchAll(/<SegmentTemplate\b([^>]*)>([\s\S]*?)<\/SegmentTemplate>/g)]
    expect(templates.length).toBeGreaterThan(1)
    for (const [, attributes, timeline] of templates) {
      const timescale = Number(/timescale="(\d+)"/.exec(attributes!)![1])
      const durations = [...timeline!.matchAll(/ d="(\d+)"/g)].map(([, d]) => Number(d) / timescale)
      const longest = Math.max(...durations)
      const offset = Number(/availabilityTimeOffset="([\d.]+)"/.exec(attributes!)![1])
      expect(longest).toBeLessThan(target / 2)
      expect(offset).toBeGreaterThan(0)
      expect(offset).toBeLessThan(longest)
      expect(longest - offset).toBeLessThan(target)
      expect(offset).toBeCloseTo(durations.at(-1)! - 1, 3)
    }
  })

  for (const partSeconds of [1, 0.5] as const) {
    it(`${partSeconds} s parts at 25 fps: PART-TARGET is ${partSeconds} across refreshes and renditions, and no listed part is longer`, async () => {
      const bundle = await build({ renditions: ["360p", "720p"], audio: "demuxed", segmentSeconds: 4, live: { lowLatency: true, partSeconds } })
      const targets = new Set<string>()
      let listed = 0
      for (let at = 0; at < 12; at += 0.25) {
        for (const [, playlist] of playlistsOf(liveAt(bundle, END + at, { lowLatency: true, window: 6, endsAt: null }).manifests)) {
          targets.add(/#EXT-X-PART-INF:PART-TARGET=([\d.]+)/.exec(playlist)![1]!)
          for (const [, seconds] of playlist.matchAll(/#EXT-X-PART:DURATION=([\d.]+)/g)) {
            expect(Number(seconds)).toBeLessThanOrEqual(partSeconds)
            listed++
          }
        }
      }
      expect([...targets]).toEqual([partSeconds.toFixed(3)])
      expect(listed).toBeGreaterThan(20)
    })
  }

  it("INDEPENDENT=YES marks exactly the parts whose first video sample is a key frame", async () => {
    const bundle = await build({ renditions: ["360p"], audio: "video-only", live: { lowLatency: true, partSeconds: 0.5 } })
    const init = bundle.files.get("init-1.m4s")!.bytes
    const flags: Array<readonly [boolean, boolean]> = []
    for (const [file, parts] of bundle.parts) {
      const bytes = bundle.files.get(file)!.bytes
      for (const part of parts) flags.push([part.independent, await opensOnKeyFrame(bytes.subarray(part.offset, part.offset + part.size), init)])
    }
    for (const [claimed, key] of flags) expect(claimed).toBe(key)
    expect(new Set(flags.map(([claimed]) => claimed))).toEqual(new Set([true, false]))
    for (let at = 0; at < 2; at += 0.25) {
      const { manifests, parts } = liveAt(bundle, END + at, { lowLatency: true, window: 6, endsAt: null })
      const [uri, cut] = [...parts][0]!
      const lines = manifests.get("playlist-1.m3u8")!.split("\n").filter((line) => line.startsWith(`#EXT-X-PART:`) && line.includes(uri))
      lines.forEach((line, index) => expect(line.includes("INDEPENDENT=YES")).toBe(cut[index]!.independent))
    }
  })

  it("RFC 8216bis 6.2.2: a completed segment keeps its parts, at the ranges they were published with, until three target durations from the end", async () => {
    const bundle = await bundleOf({ lowLatency: true })
    const playlist = liveAt(bundle, END, { lowLatency: true, window: 6, endsAt: null }).manifests.get("playlist-1.m3u8")!
    const lines = playlist.split("\n")
    const written = /#EXT-X-PRELOAD-HINT:[^\n]*URI="([^"]+)"/.exec(playlist)![1]!
    const listed = lines.filter((line) => line.startsWith("#EXT-X-PART:")).map((line) => ({
      uri: /URI="([^"]+)"/.exec(line)![1]!,
      size: Number(/BYTERANGE="(\d+)@(\d+)"/.exec(line)![1]),
      offset: Number(/BYTERANGE="(\d+)@(\d+)"/.exec(line)![2])
    }))
    const behind = listed.filter(({ uri }) => uri !== written)
    const numberOf = (uri: string) => Number(/-(\d+)\.m4s$/.exec(uri)![1])
    expect(new Set(behind.map(({ uri }) => uri)).size).toBeGreaterThan(0)
    for (const { offset, size, uri } of behind) {
      expect(lines, `${uri} is listed as a segment of its own`).toContain(uri)
      expect(partsOf(bundle, "1", numberOf(uri))).toContainEqual(expect.objectContaining({ offset, size }))
    }
    const oldest = Math.min(...behind.map(({ uri }) => numberOf(uri)))
    const mediaSequence = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)![1])
    const targetDuration = Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(playlist)![1])
    const extinfs = [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map(([, seconds]) => Number(seconds))
    expect(extinfs.slice(oldest - mediaSequence).reduce((total, seconds) => total + seconds, 0)).toBeLessThanOrEqual(3 * targetDuration)
    expect(behind.some(({ uri }) => numberOf(uri) === mediaSequence), "the front of the window let its parts go").toBe(false)
  })
})

describe("the window as the packager writes it", { timeout: 120_000 }, () => {
  const extinfsOf = (playlist: string) => playlist.match(/#EXTINF/g)?.length ?? 0
  const tag = (text: string, name: string) => new RegExp(`^#${name}:(.*)$`, "m").exec(text)?.[1]

  it("a media playlist lists exactly the window under the whole rendition's target and map, and says nothing of being finished", async () => {
    const bundle = await bundleOf({})
    const instant = liveAt(bundle, END, { lowLatency: false, window: 5, endsAt: null })
    expectListedBack(instant.manifests, 10)
    const video = new Set(videoPlaylistsOf(bundle, instant.manifests).map(([name]) => name))
    expect(video.size).toBeGreaterThan(0)
    for (const [name, playlist] of playlistsOf(instant.manifests)) {
      const vod = new TextDecoder().decode(bundle.files.get(name)!.bytes)
      for (const finished of ["#EXT-X-ENDLIST", "#EXT-X-PLAYLIST-TYPE"]) expect(playlist).not.toContain(finished)
      expect(tag(playlist, "EXT-X-TARGETDURATION")).toBe(tag(vod, "EXT-X-TARGETDURATION"))
      expect(tag(playlist, "EXT-X-MAP")).toBe(tag(vod, "EXT-X-MAP"))
      expect(playlist.match(/#EXT-X-MEDIA-SEQUENCE/g)).toHaveLength(1)
      const sequence = Number(tag(playlist, "EXT-X-MEDIA-SEQUENCE"))
      const uris = playlist.split("\n").filter((line) => line.startsWith("segment-"))
      expect(uris.map((uri) => Number(/-(\d+)\.m4s$/.exec(uri)![1]))).toEqual(uris.map((_, at) => sequence + at))
      if (video.has(name)) expect(uris).toHaveLength(5)
    }
  })

  it("the MPD is dynamic on the clock's epoch, its first Period at 0, each timeline the window its playlist lists, advising no presentation delay", async () => {
    const bundle = await bundleOf({})
    const instant = liveAt(bundle, END, { lowLatency: false, window: 5, endsAt: null })
    const mpd = instant.manifests.get("master.mpd")!
    expect(mpd).toMatch(/<MPD[^>]*type="dynamic"/)
    expect(mpd).not.toContain("mediaPresentationDuration")
    expect(mpd).toContain('availabilityStartTime="2024-01-01T00:00:00.000Z"')
    expect(mpd).toContain('minimumUpdatePeriod="PT2S"')
    expect(mpd).toMatch(/<Period\b[^>]*\bstart="PT0S"/)
    expect(mpd, "the origin's LIVE_MANIFESTS advises none").not.toContain("suggestedPresentationDelay")
    const templates = [...mpd.matchAll(/<SegmentTemplate media="segment-(\d+)-\$Number\$\.m4s"[^>]*startNumber="(\d+)"[^>]*>([\s\S]*?)<\/SegmentTemplate>/g)]
    expect(templates.length).toBeGreaterThan(1)
    for (const [, id, startNumber, timeline] of templates) {
      expect(startNumber).toBe(tag(instant.manifests.get(`playlist-${id}.m3u8`)!, "EXT-X-MEDIA-SEQUENCE"))
      expect(timeline!.match(/<S t=/g)).toHaveLength(extinfsOf(instant.manifests.get(`playlist-${id}.m3u8`)!))
    }
    expect(mpd).not.toContain("availabilityTimeOffset")
    expect(mpd).not.toContain("ServiceDescription")
  })

  it("low latency lists the parts that exist, consecutively, and hints the next at the byte it starts", async () => {
    const bundle = await build({ renditions: ["360p"], audio: "video-only", live: { lowLatency: true, partSeconds: 0.5 } })
    for (const at of [0.3, 0.8, 1.3]) {
      const { manifests, parts } = liveAt(bundle, END + at, { lowLatency: true, window: 6, endsAt: null })
      const playlist = manifests.get("playlist-1.m3u8")!
      const [uri, cut] = [...parts][0]!
      const ranges = playlist.split("\n").filter((line) => line.startsWith("#EXT-X-PART:") && line.includes(`"${uri}"`))
        .map((line) => /BYTERANGE="(\d+)@(\d+)"/.exec(line)!.slice(1).map(Number))
      expect(ranges.length).toBeLessThan(cut.length)
      expect(ranges).toEqual(cut.slice(0, ranges.length).map(({ offset, size }) => [size, offset]))
      ranges.forEach(([, offset], index) => expect(offset).toBe(index === 0 ? 0 : ranges[index - 1]![0]! + ranges[index - 1]![1]!))
      expect(tag(playlist, "EXT-X-PRELOAD-HINT")).toBe(`TYPE=PART,URI="${uri}",BYTERANGE-START=${cut[ranges.length]!.offset}`)
      expect(tag(playlist, "EXT-X-SERVER-CONTROL")).toBe("CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.500")
      expect(tag(playlist, "EXT-X-PART-INF")).toBe("PART-TARGET=0.500")
      expect(tag(playlist, "EXT-X-VERSION")).toBe("6")
      expect(playlist.split("\n")[0]).toBe("#EXTM3U")
    }
  })

  it("a low-latency MPD lists the segment in production, available a part in, and states its latency only in a ServiceDescription", async () => {
    const bundle = await build({ renditions: ["360p"], audio: "demuxed", live: { lowLatency: true, partSeconds: 0.5 } })
    const mpd = liveAt(bundle, END, { lowLatency: true, window: 6, endsAt: null }).manifests.get("master.mpd")!
    const holdBack = Number(/PART-HOLD-BACK=([\d.]+)/.exec(liveAt(bundle, END, { lowLatency: true, window: 6, endsAt: null }).manifests.get("playlist-1.m3u8")!)![1])
    const target = Number(/<Latency target="(\d+)"/.exec(mpd)![1]) / 1000
    expect(mpd).not.toContain("suggestedPresentationDelay")
    expect(target).toBeGreaterThanOrEqual(holdBack)
    expect(target).toBeGreaterThanOrEqual(3 * 0.5)
    const manifests = liveAt(bundle, END, { lowLatency: true, window: 6, endsAt: null }).manifests
    for (const [, attributes, timeline] of mpd.matchAll(/<SegmentTemplate\b([^>]*)>([\s\S]*?)<\/SegmentTemplate>/g)) {
      const timescale = Number(/timescale="(\d+)"/.exec(attributes!)![1])
      const durations = [...timeline!.matchAll(/ d="(\d+)"/g)].map(([, d]) => Number(d) / timescale)
      const id = /media="segment-(\d+)-/.exec(attributes!)![1]
      expect(durations, "the window and the segment in production").toHaveLength(extinfsOf(manifests.get(`playlist-${id}.m3u8`)!) + 1)
      expect(target).toBeGreaterThan(2 * Math.max(...durations))
      expect(attributes).toContain('availabilityTimeComplete="false"')
      expect(Number(/availabilityTimeOffset="([\d.]+)"/.exec(attributes!)![1])).toBeCloseTo(durations.at(-1)! - 0.5, 3)
    }
  })
})

describe("a live stream that ends", { timeout: 120_000 }, () => {
  it("RFC 8216bis 6.2.1: from endsAt each media playlist is its window at endsAt with EXT-X-ENDLIST, and never changes again", async () => {
    const bundle = await bundleOf({})
    const [before, at, later] = [END - 0.001, END, END + 600].map((now) => liveAt(bundle, now, { lowLatency: false, window: 6, endsAt: END }))
    expect([before!.ended, at!.ended, later!.ended]).toEqual([false, true, true])
    const playlists = playlistsOf(at!.manifests)
    expect(playlists.length).toBeGreaterThan(1)
    for (const [name, ended] of playlists) {
      expect(before!.manifests.get(name)).not.toContain("#EXT-X-ENDLIST")
      expect(ended).toBe(`${liveAt(bundle, END, { lowLatency: false, window: 6, endsAt: null }).manifests.get(name)!.trimEnd()}\n#EXT-X-ENDLIST\n`)
      expect(later!.manifests.get(name)).toBe(ended)
      expect(ended.trimEnd().split("\n").at(-2)).toMatch(new RegExp(`-${liveReadAt(bundle, END, { lowLatency: false, window: 6, endsAt: END }).ending!.playlists.get(name)!.last}\\.m4s$`))
    }
    expect([...later!.segments.keys()]).toEqual([...at!.segments.keys()])
  })

  it("DASH-IF Timing Model 13.6.1: the ended MPD stays dynamic, drops @minimumUpdatePeriod and ends where every track still has media", async () => {
    const bundle = await bundleOf({})
    for (const end of [END, BUNDLE_EPOCH + 3620.5, BUNDLE_EPOCH + 3633.7]) {
      const live = liveAt(bundle, end - 0.001, { lowLatency: false, window: 6, endsAt: end }).manifests.get("master.mpd")!
      const ended = liveAt(bundle, end, { lowLatency: false, window: 6, endsAt: end }).manifests.get("master.mpd")!
      expect(live).toContain("minimumUpdatePeriod")
      expect(ended).toMatch(/<MPD[^>]*type="dynamic"/)
      expect(ended).not.toContain("minimumUpdatePeriod")
      const duration = parseISODuration(/mediaPresentationDuration="([^"]+)"/.exec(ended)![1]!)!
      const ends = [...ended.matchAll(/<AdaptationSet[\s\S]*?<\/AdaptationSet>/g)].map(([set]) => {
        const [, t, d] = [...set.matchAll(/<S t="(\d+)" d="(\d+)"/g)].at(-1)!
        return (Number(t) + Number(d)) / Number(/timescale="(\d+)"/.exec(set)![1])
      })
      expect(ends.length).toBeGreaterThan(1)
      expect(duration).toBeCloseTo(Math.min(...ends), 3)
    }
  })

  it("low latency stops at the end: no part, preload hint or segment in production is listed", async () => {
    const bundle = await bundleOf({ lowLatency: true })
    const live = liveAt(bundle, END - 0.001, { lowLatency: true, window: 6, endsAt: END })
    const ended = liveAt(bundle, END, { lowLatency: true, window: 6, endsAt: END })
    expect(live.parts.size).toBeGreaterThan(0)
    expect(ended.parts.size).toBe(0)
    for (const [, playlist] of playlistsOf(ended.manifests)) for (const tag of ["#EXT-X-PART", "#EXT-X-PRELOAD-HINT"]) expect(playlist).not.toContain(tag)
    expect(ended.manifests.get("master.mpd")).not.toContain("availabilityTimeOffset")
  })
})
