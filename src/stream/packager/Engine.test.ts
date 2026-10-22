import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import {
  BufferSource,
  CustomSource,
  FilePathSource,
  iterateIsobmffBoxes,
  parsePsshBoxContents,
  psshContentsOffset,
  serializeManifest,
  type Source,
  type SourceRef
} from "mediabunny"
import { failureOf, ran, valueOf } from "beeframe/gen/Testing"
import { staticProtection, SYSTEM_ID } from "beeframe/packager/drm/Domain"
import {
  fileOf,
  type IndexedRendition,
  type IndexedSegment,
  indexOf,
  initOf,
  readRange,
  segmentOf,
  type SegmentLocation,
  type StreamFiles,
  type SegmentIndex,
  trimmed
} from "./Engine.ts"
import { hlsMediaOf, manifestOf, PLAIN_MANIFEST, type MediaPlaylistOptions, SERVE_NAMING } from "./Manifest.ts"
import { AD_MARKERS } from "./Markers.ts"
import { PLAIN_WRITING, PROGRESSIVE_SEGMENT_SECONDS } from "./Progressive.ts"

const mediaOf = (index: SegmentIndex, id: string, more: Partial<MediaPlaylistOptions> = {}) =>
  hlsMediaOf(index, index.renditions.find((each) => each.id === id)!, { segments: "cmaf", protection: undefined, live: undefined, partial: undefined, naming: SERVE_NAMING, file: undefined, epoch: undefined, targetDuration: undefined, markers: AD_MARKERS, reports: [], start: null, ...more })


const fixture = (name: string) => join(import.meta.dirname, "fixtures", name)
const VIDEO_SIDX = fixture("cmaf-video-sidx.mp4")
const VIDEO_NOSIDX = fixture("cmaf-video-nosidx.mp4")
const AUDIO_SIDX = fixture("cmaf-audio-sidx.mp4")

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const cbcs = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })
const cenc = staticProtection({ scheme: "cenc", kid, key, systems: ["clearkey"] })

/** These refs live as long as the file: a dropped one is collected and takes its source with it. */
const refs: Array<SourceRef> = []

const sourceOf = (path: string) => {
  const source = new FilePathSource(path)
  refs.push(source.ref())
  return source
}

const filesOf = (renditions: ReadonlyArray<{ id: string; path: string; kind: "video" | "audio" }>): StreamFiles => ({
  name: "stream-1",
  renditions: renditions.map(({ id, kind, path }) => ({ id, kind, source: sourceOf(path) }))
})

const videoFiles = () => filesOf([{ id: "v0", path: VIDEO_SIDX, kind: "video" }])

const indexed = (files: StreamFiles) => ran(indexOf(files, PROGRESSIVE_SEGMENT_SECONDS, PLAIN_WRITING))

const inFile = (location: SegmentLocation | IndexedRendition["init"]) => {
  if (location._tag !== "InFile") throw new Error("not a range of the source")
  return location
}

const spanOf = (bytes: Uint8Array, { location }: IndexedSegment) => {
  const { begin, end } = inFile(location)
  return bytes.subarray(begin, end + 1)
}

const mdatOf = (bytes: Uint8Array) => {
  for (const box of iterateIsobmffBoxes(bytes)) {
    if (box.type === "mdat") return bytes.subarray(box.start + box.headerSize, box.start + box.size)
  }
  return new Uint8Array()
}

describe("indexOf", () => {
  it("describes a fragmented CMAF source through its sidx: init range, and each segment's byte range and time", async () => {
    const index = await indexed(videoFiles())
    const [rendition] = index.renditions
    assert.strictEqual(index.stream, "stream-1")
    assert.strictEqual(rendition!.kind, "video")
    assert.strictEqual(rendition!.trackId, 1)
    assert.strictEqual(rendition!.timescale, 12800)
    assert.strictEqual(inFile(rendition!.init).begin, 0)
    assert.isAbove(inFile(rendition!.init).end, 0)
    assert.deepStrictEqual(rendition!.segments.map(({ n }) => n), [1, 2, 3])
    assert.strictEqual(rendition!.width, 160)
    assert.strictEqual(rendition!.height, 90)
    assert.match(rendition!.codecs!, /^avc1\./)
    assert.isAbove(rendition!.bandwidth, 0)
    assert.strictEqual(rendition!.segments[0]!.start, 0.08)
    for (const segment of rendition!.segments) assert.isAbove(segment.duration, 0)
  })

  it("names every segment's bytes exactly: each range starts on a moof and they do not overlap", async () => {
    const bytes = new Uint8Array(readFileSync(VIDEO_SIDX))
    const index = await indexed(videoFiles())
    const moofs = [...iterateIsobmffBoxes(bytes)].filter((box) => box.type === "moof").map((box) => box.start)
    const segments = index.renditions[0]!.segments
    assert.deepStrictEqual(segments.map(({ location }) => inFile(location).begin), moofs)
    for (const [position, segment] of segments.entries()) {
      assert.strictEqual([...iterateIsobmffBoxes(spanOf(bytes, segment))][0]!.type, "moof")
      const next = segments[position + 1]
      if (next !== undefined) assert.isBelow(inFile(segment.location).end, inFile(next.location).begin)
    }
  })

  // A `sidx` states presentation time and a scan reads the `tfdt`, a decode time: these B-frame fixtures differ by
  // 0.08 s (1024 ticks of 12800) unless the scan adds the composition offset.
  it("reaches one timeline whether it read an index or scanned for the segments", async () => {
    const startsOf = async (path: string) =>
      (await indexed(filesOf([{ id: "v0", path, kind: "video" }]))).renditions[0]!.segments.map(({ start }) => start)
    const [read, scanned] = [await startsOf(VIDEO_SIDX), await startsOf(VIDEO_NOSIDX)]
    assert.deepStrictEqual(read, scanned, "the same media described two timelines depending on how it was indexed")
    assert.strictEqual(read[0], 0.08, "a presentation timeline opens where the earliest sample is shown, not where it is decoded")
  })

  it("scans the moofs of a source with no sidx, and reaches the same segmentation", async () => {
    const scanned = await indexed(filesOf([{ id: "v0", path: VIDEO_NOSIDX, kind: "video" }]))
    const bytes = new Uint8Array(readFileSync(VIDEO_NOSIDX))
    const rendition = scanned.renditions[0]!
    assert.strictEqual(rendition.timescale, 12800)
    assert.deepStrictEqual(rendition.segments.map(({ n }) => n), [1, 2, 3])
    assert.deepStrictEqual(
      rendition.segments.map(({ location }) => inFile(location).begin),
      [...iterateIsobmffBoxes(bytes)].filter((box) => box.type === "moof").map((box) => box.start)
    )
    assert.strictEqual(inFile(rendition.init).begin, 0)
    assert.strictEqual(inFile(rendition.init).end, inFile(rendition.segments[0]!.location).begin - 1)
    for (const segment of rendition.segments) assert.isAbove(segment.duration, 0)
  })

  it("refuses a source with no sidx whose moof states no tfdt as SourceMalformed, rather than placing it at zero", async () => {
    const bytes = new Uint8Array(readFileSync(VIDEO_NOSIDX))
    bytes.set(new TextEncoder().encode("free"), Buffer.from(bytes).indexOf("tfdt"))
    const source = new BufferSource(bytes)
    refs.push(source.ref())
    const failure = await failureOf(indexOf({ name: "stream-1", renditions: [{ id: "v0", source, kind: "video" }] }, PROGRESSIVE_SEGMENT_SECONDS, PLAIN_WRITING))
    assert.strictEqual(failure._tag, "SourceMalformed")
  })

  it("indexes an audio rendition beside a video one", async () => {
    const index = await indexed(filesOf([{ id: "v0", path: VIDEO_SIDX, kind: "video" }, { id: "a0", path: AUDIO_SIDX, kind: "audio" }]))
    assert.deepStrictEqual(index.renditions.map(({ id }) => id), ["v0", "a0"])
    assert.deepStrictEqual(index.renditions.map(({ kind }) => kind), ["video", "audio"])
    assert.match(index.renditions[1]!.codecs!, /^mp4a\./)
    assert.isNull(index.renditions[1]!.width)
  })

  it("addresses a fragmented track by its own tkhd track_ID, through its sidx and by a scan, not by its place among the file's tracks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-track-id-"))
    try {
      const fragmentedAs = (name: string, flags: string) => {
        const file = join(dir, name)
        execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=d=6", "-c:a", "aac", "-streamid", "0:7", "-use_stream_ids_as_track_ids", "1", "-frag_duration", "2000000", "-movflags", flags, file])
        return file
      }
      for (const path of [fragmentedAs("sidx.mp4", "+frag_custom+empty_moov+default_base_moof+global_sidx+dash"), fragmentedAs("scanned.mp4", "+frag_custom+empty_moov+default_base_moof")]) {
        const [rendition] = (await indexed(filesOf([{ id: "a0", path, kind: "audio" }]))).renditions
        assert.strictEqual(rendition!.trackId, 7, path)
        assert.strictEqual(rendition!.timescale, 44_100)
        assert.isAtLeast(rendition!.segments.length, 3)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("states the CODECS of the init it writes from a progressive avc3 or hev1 source, whose parameter sets it moves out of band as avc1 or hvc1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-in-band-"))
    try {
      for (const [encoder, inBand, outOfBand] of [["libx264", "avc3", "avc1"], ["libx265", "hev1", "hvc1"]] as const) {
        const path = join(dir, `${inBand}.mp4`)
        execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=64x36:r=25:d=4", "-c:v", encoder, "-x265-params", "log-level=error", "-g", "25", "-tag:v", inBand, "-pix_fmt", "yuv420p", path])
        const [rendition] = (await indexed(filesOf([{ id: "v0", path, kind: "video" }]))).renditions
        const init = rendition!.init._tag === "Made" ? rendition!.init.bytes : assert.fail("a progressive source's init is written")
        const entries = [...iterateIsobmffBoxes(init)].length > 0 ? ["avc1", "avc3", "hvc1", "hev1"].filter((fourcc) => Buffer.from(init).includes(fourcc)) : []
        assert.include(entries, outOfBand, `${inBand}: the init's sample entry`)
        assert.notInclude(entries, inBand)
        assert.strictEqual(rendition!.codecs!.slice(0, 4), outOfBand, `${inBand}: CODECS as the init states it`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses a file whose init states encryption, since it cannot decrypt it to re-package it", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const source = fileOf(files.renditions[0]!.source)
    const pieces = [
      await ran(initOf(index, "v0", undefined, source, cenc)),
      ...await Promise.all(index.renditions[0]!.segments.map(({ n }) => ran(segmentOf(index, "v0", n, source, cenc))))
    ]
    const encrypted = new BufferSource(Buffer.concat(pieces))
    refs.push(encrypted.ref())
    const failure = await failureOf(indexOf({ name: "stream-1", renditions: [{ id: "v0", source: encrypted, kind: "video" }] }, PROGRESSIVE_SEGMENT_SECONDS, PLAIN_WRITING))
    assert.strictEqual(failure._tag, "SourceUnsupported")
    assert.include(failure.error, "v0 is encrypted (cenc in its init)")
  })

  it("round-trips through Schema and holds no key material", async () => {
    const index = await indexed(videoFiles())
    const text = JSON.stringify(index, (_key, value) => (value instanceof Uint8Array ? hexOf(value) : value))
    assert.deepStrictEqual(structuredClone(index), index)
    assert.notInclude(text.toLowerCase(), hexOf(key))
    assert.notInclude(text.toLowerCase(), hexOf(kid))
    assert.notInclude(text.toLowerCase(), "key")
  })

  it("fails with SourceUnreadable when the source is short of what it claims, so nothing is built from it", async () => {
    const whole = new Uint8Array(readFileSync(VIDEO_SIDX))
    const short: Source = new CustomSource({
      getSize: () => Promise.resolve(whole.length),
      read: (start, end) => Promise.resolve(whole.subarray(start, Math.min(end, whole.length - 64)))
    })
    const failure = await failureOf(indexOf({ name: "stream-1", renditions: [{ id: "v0", source: short, kind: "video" }] }, PROGRESSIVE_SEGMENT_SECONDS, PLAIN_WRITING))
    assert.strictEqual(failure._tag, "SourceUnreadable")
  })
})

describe("segmentOf", () => {
  it("fails with SourceMalformed when the samples are not the codec the init declares, which no retry mends", async () => {
    const bytes = new Uint8Array(readFileSync(VIDEO_SIDX))
    bytes.set(new TextEncoder().encode("vp09"), Buffer.from(bytes).indexOf("avc1"))
    const source = new BufferSource(bytes)
    refs.push(source.ref())
    const index = await indexed({ name: "stream-1", renditions: [{ id: "v0", kind: "video", source }] })
    const failure = await failureOf(segmentOf(index, "v0", 1, fileOf(source), cenc))
    assert.strictEqual(failure._tag, "SourceMalformed")
  })

  it("returns the source's own bytes when there is no protection", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const bytes = new Uint8Array(readFileSync(VIDEO_SIDX))
    const segment = index.renditions[0]!.segments[1]!
    const served = await ran(segmentOf(index, "v0", 2, fileOf(files.renditions[0]!.source), undefined))
    assert.deepStrictEqual(served, spanOf(bytes, segment))
  })

  it("serves a segment requested before any init, because it reads the init itself", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const served = await ran(segmentOf(index, "v0", 1, fileOf(files.renditions[0]!.source), cbcs))
    assert.isAbove(served.length, 0)
    assert.strictEqual([...iterateIsobmffBoxes(served)][0]!.type, "moof")
  })

  it("is byte-identical across two calls under cbcs, whose IV is constant", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const source = files.renditions[0]!.source
    const [first, second] = await Promise.all([
      ran(segmentOf(index, "v0", 2, fileOf(source), cbcs)),
      ran(segmentOf(index, "v0", 2, fileOf(source), cbcs))
    ])
    assert.deepStrictEqual(first, second)
  })

  it("fails for a rendition or a segment the index does not describe", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const source = files.renditions[0]!.source
    assert.strictEqual((await failureOf(segmentOf(index, "nope", 1, fileOf(source), undefined)))._tag, "UnknownRendition")
    assert.strictEqual((await failureOf(segmentOf(index, "v0", 99, fileOf(source), undefined)))._tag, "UnknownRendition")
  })

  it("decrypts back to the source's bytes with mp4decrypt, and a wrong key does not", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const source = files.renditions[0]!.source
    const bytes = new Uint8Array(readFileSync(VIDEO_SIDX))
    const scratch = mkdtempSync(join(tmpdir(), "jit-decrypt-"))
    try {
      for (const protection of [cbcs, cenc]) {
        const init = await ran(initOf(index, "v0", undefined, fileOf(source), protection))
        const encrypted = await ran(segmentOf(index, "v0", 1, fileOf(source), protection))
        const file = join(scratch, `${protection.scheme}.mp4`)
        writeFileSync(file, Buffer.concat([init, encrypted]))
        const decrypt = (hex: string, out: string) => {
          execFileSync("mp4decrypt", ["--key", `1:${hex}`, file, join(scratch, out)], { stdio: ["ignore", "ignore", "ignore"] })
          return mdatOf(new Uint8Array(readFileSync(join(scratch, out))))
        }
        const clear = mdatOf(spanOf(bytes, index.renditions[0]!.segments[0]!))
        assert.deepStrictEqual(decrypt(hexOf(key), `right-${protection.scheme}.mp4`), clear, protection.scheme)
        assert.notDeepEqual(decrypt("ff".repeat(16), `wrong-${protection.scheme}.mp4`), clear, protection.scheme)
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe("manifestOf", () => {
  it("writes a master playlist and a media playlist that address the origin's own routes", async () => {
    const index = await indexed(filesOf([{ id: "v0", path: VIDEO_SIDX, kind: "video" }, { id: "a0", path: AUDIO_SIDX, kind: "audio" }]))
    const master = serializeManifest(manifestOf(index, "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
    assert.include(master, "v0/index.m3u8")
    assert.include(master, 'TYPE=AUDIO,GROUP-ID="audio"')
    assert.include(master, "a0/index.m3u8")
    assert.match(master, /RESOLUTION=160x90/)
    const media = serializeManifest(mediaOf(index, "v0", { segments: "cmaf" }))
    assert.include(media, "#EXT-X-MAP:URI=\"init.mp4\"")
    assert.include(media, "1.m4s")
    assert.include(media, "#EXT-X-ENDLIST")
    assert.strictEqual(media.match(/#EXT-X-MAP/g)?.length, 1)
  })

  it("signals the protection scheme, the default kid and ClearKey, and never the key itself", async () => {
    const index = await indexed(videoFiles())
    const mpd = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, protection: cbcs }))
    assert.include(mpd, "urn:mpeg:dash:mp4protection:2011")
    assert.include(mpd, 'value="cbcs"')
    assert.include(mpd.toLowerCase(), hexOf(kid).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"))
    assert.notInclude(mpd.toLowerCase(), hexOf(key))
    const media = serializeManifest(mediaOf(index, "v0", { segments: "cmaf", protection: cbcs }))
    assert.include(media, "#EXT-X-KEY:METHOD=SAMPLE-AES")
    assert.notInclude(media.toLowerCase(), hexOf(key))
  })

  it("writes an MPD whose SegmentList addresses each segment and its init", async () => {
    const index = await indexed(videoFiles())
    const mpd = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
    assert.include(mpd, 'type="static"')
    assert.include(mpd, "v0/init.mp4")
    assert.include(mpd, "v0/1.m4s")
    assert.include(mpd, "v0/3.m4s")
    assert.include(mpd, "<SegmentTimeline>")
    assert.match(mpd, /mediaPresentationDuration="[^"]+"/)
  })
})

describe("trimmed", () => {
  const spans = (index: SegmentIndex, id: string) => index.renditions.find((each) => each.id === id)!.segments

  it("keeps the segments the window overlaps under the stream's own numbers and times", async () => {
    const whole = await indexed(filesOf([{ id: "v0", path: VIDEO_SIDX, kind: "video" }, { id: "a0", path: AUDIO_SIDX, kind: "audio" }]))
    const second = spans(whole, "v0")[1]!
    const cut = valueOf(trimmed(whole, { start: second.start + second.duration / 2, end: 1000 }))
    assert.deepStrictEqual(spans(cut, "v0"), spans(whole, "v0").slice(1))
    assert.deepStrictEqual(spans(cut, "v0").map(({ n }) => n), [2, 3])
    assert.deepStrictEqual(spans(cut, "a0"), spans(whole, "a0").filter((segment) => segment.start + segment.duration > second.start + second.duration / 2))
  })

  it("keeps a segment the window only overlaps, so a window inside one segment still plays", async () => {
    const whole = await indexed(videoFiles())
    const first = spans(whole, "v0")[0]!
    const cut = valueOf(trimmed(whole, { start: first.start + first.duration / 2, end: first.start + first.duration * 0.6 }))
    assert.deepStrictEqual(spans(cut, "v0").map(({ location }) => location), [first.location])
  })

  it("writes manifests that link the stream's own segments and present from the window's first", async () => {
    const whole = await indexed(videoFiles())
    const second = spans(whole, "v0")[1]!
    const cut = valueOf(trimmed(whole, { start: second.start, end: 1000 }))
    const { timescale } = whole.renditions[0]!
    const mpd = serializeManifest(manifestOf(cut, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, window: { start: second.start, end: 1000 } }))
    assert.notInclude(mpd, "v0/1.m4s")
    assert.include(mpd, "v0/2.m4s")
    assert.include(mpd, 'startNumber="2"')
    assert.include(mpd, `<S t="${Math.round(second.start * timescale)}"`)
    assert.include(mpd, `presentationTimeOffset="${Math.round(second.start * timescale)}"`)
    const media = serializeManifest(mediaOf(cut, "v0", { segments: "cmaf" }))
    assert.include(media, "#EXT-X-MEDIA-SEQUENCE:2")
    assert.deepStrictEqual(media.split("\n").filter((line) => line.endsWith(".m4s")), ["2.m4s", "3.m4s"])
  })

  it("refuses a window outside the stream and one that is not a window", async () => {
    const whole = await indexed(videoFiles())
    const failed = (start: number, end: number) => {
      const result = trimmed(whole, { start, end })
      if (result.ok) throw new Error("the window was kept")
      return result.error
    }
    assert.strictEqual(failed(900, 1000)._tag, "WindowOutsideStream")
    assert.include(failed(900, 1000).error, "holds no segment")
    assert.include(failed(5, 5).error, "0 <= start < end")
    assert.include(failed(-1, 10).error, "0 <= start < end")
    assert.include(failed(0, Number.NaN).error, "0 <= start < end")
  })
})

const kidTwo = bytesOfHex("aa1112131415161718191a1b1c1d1e1f")!
const keyTwo = bytesOfHex("bb2122232425262728292a2b2c2d2e2f")!

/** A fragment's `tfdt`: the decode time key periods are stated against, which is not the manifest's start. */
const tfdtOf = (segment: Uint8Array) => {
  const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength)
  for (const moof of iterateIsobmffBoxes(segment)) {
    if (moof.type !== "moof") continue
    for (const traf of iterateIsobmffBoxes(segment, moof.start + moof.headerSize, moof.start + moof.size)) {
      if (traf.type !== "traf") continue
      for (const box of iterateIsobmffBoxes(segment, traf.start + traf.headerSize, traf.start + traf.size)) {
        if (box.type !== "tfdt") continue
        const at = box.start + box.headerSize
        return segment[at] === 1 ? Number(view.getBigUint64(at + 4)) : view.getUint32(at + 4)
      }
    }
  }
  return 0
}

const rotatingOver = (boundary: number) => ({
  ...cbcs,
  keys: [{
    trackId: 1,
    kid,
    key,
    periods: [
      { kid, key, start: 0, duration: boundary },
      { kid: kidTwo, key: keyTwo, start: boundary, duration: 1000 }
    ]
  }]
})

const carries = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(text)

const rotatingAt = (...segments: ReadonlyArray<number>) => ({
  ...cbcs,
  keys: [{ trackId: 1, kid, key, periods: segments.map((segment, at) => ({ kid: at === 0 ? kid : kidTwo, key: at === 0 ? key : keyTwo, segment })) }]
})

const decryptsUnderFirstKey = (init: Uint8Array, segment: Uint8Array, clear: Uint8Array) => {
  const scratch = mkdtempSync(join(tmpdir(), "jit-rotate-"))
  try {
    const file = join(scratch, "rotated.mp4")
    writeFileSync(file, Buffer.concat([init, segment]))
    const out = join(scratch, "out.mp4")
    execFileSync("mp4decrypt", ["--key", `1:${hexOf(key)}`, file, out], { stdio: ["ignore", "ignore", "ignore"] })
    return Buffer.from(mdatOf(new Uint8Array(readFileSync(out)))).equals(Buffer.from(clear))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

describe("key rotation stated by segment", () => {
  for (const [name, path] of [["sidx", VIDEO_SIDX], ["scan", VIDEO_NOSIDX]] as const) {
    it(`switches the seig group exactly at segment 3's tfdt, as a period stated there in decode time does (${name})`, async () => {
      const files = filesOf([{ id: "v0", path, kind: "video" }])
      const index = await indexed(files)
      const source = files.renditions[0]!.source
      const bytes = new Uint8Array(readFileSync(path))
      const third = index.renditions[0]!.segments[2]!
      const atThird = rotatingOver(tfdtOf(spanOf(bytes, third)) / index.renditions[0]!.timescale)
      const [second, last] = await Promise.all([2, 3].map((n) => ran(segmentOf(index, "v0", n, fileOf(source), rotatingAt(1, 3)))))
      assert.isFalse(carries(second!, "seig"))
      assert.deepStrictEqual(second, await ran(segmentOf(index, "v0", 2, fileOf(source), cbcs)))
      assert.isTrue(carries(last!, "seig") && Buffer.from(last!).includes(Buffer.from(kidTwo)))
      assert.deepStrictEqual(last, await ran(segmentOf(index, "v0", 3, fileOf(source), atThird)))
    })
  }

  it("decrypts segment 2 under the first key and not segment 3", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const source = files.renditions[0]!.source
    const bytes = new Uint8Array(readFileSync(VIDEO_SIDX))
    const init = await ran(initOf(index, "v0", undefined, fileOf(source), rotatingAt(1, 3)))
    const clearOf = (n: number) => mdatOf(spanOf(bytes, index.renditions[0]!.segments[n - 1]!))
    const servedOf = (n: number) => ran(segmentOf(index, "v0", n, fileOf(source), rotatingAt(1, 3)))
    assert.isTrue(decryptsUnderFirstKey(init, await servedOf(2), clearOf(2)))
    assert.isFalse(decryptsUnderFirstKey(init, await servedOf(3), clearOf(3)))
  })

  it("refuses periods that do not ascend, or that leave a segment with none in force", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const refusalOf = (segments: ReadonlyArray<number>) =>
      failureOf(segmentOf(index, "v0", 1, fileOf(files.renditions[0]!.source), rotatingAt(...segments)))
    for (const segments of [[1, 3, 3], [1, 2.5]]) {
      const failure = await refusalOf(segments)
      assert.strictEqual(failure._tag, "KeyError")
      assert.include(failure.error, segments.join(", "))
    }
    const unkeyed = await refusalOf([2, 3])
    assert.strictEqual(unkeyed._tag, "KeyError")
    assert.include(unkeyed.error, "in force at segment 1")
  })
})

describe("key rotation", () => {
  it("encrypts a segment past the period boundary under the second key, and names it in a seig group", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const source = files.renditions[0]!.source
    const bytes = new Uint8Array(readFileSync(VIDEO_SIDX))
    const third = index.renditions[0]!.segments[2]!
    const boundary = tfdtOf(spanOf(bytes, third)) / index.renditions[0]!.timescale
    assert.notStrictEqual(boundary, third.start, "the decode time of a segment is not its presentation start")

    const rotating = rotatingOver(boundary)
    const [first, last] = await Promise.all([
      ran(segmentOf(index, "v0", 1, fileOf(source), rotating)),
      ran(segmentOf(index, "v0", 3, fileOf(source), rotating))
    ])
    assert.isFalse(carries(first, "seig"), "the first period is what tenc already states")
    assert.isTrue(carries(last, "seig"))
    assert.isTrue(Buffer.from(last).includes(Buffer.from(kidTwo)))
    assert.isFalse(Buffer.from(first).includes(Buffer.from(kidTwo)))
    assert.notDeepEqual(last, await ran(segmentOf(index, "v0", 3, fileOf(source), cbcs)))
    assert.deepStrictEqual(first, await ran(segmentOf(index, "v0", 1, fileOf(source), cbcs)))
  })

  it("refuses periods that leave a gap, so no sample is encrypted under a key nothing announces", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const gapped = {
      ...cbcs,
      keys: [{ trackId: 1, kid, key, periods: [{ kid, key, start: 0, duration: 1 }, { kid: kidTwo, key: keyTwo, start: 2, duration: 10 }] }]
    }
    const failure = await failureOf(segmentOf(index, "v0", 1, fileOf(files.renditions[0]!.source), gapped))
    assert.strictEqual(failure._tag, "SourceUnreadable")
    assert.include(failure.error, "period")
  })

  it("no longer decrypts a rotated segment under the first key", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const source = files.renditions[0]!.source
    const bytes = new Uint8Array(readFileSync(VIDEO_SIDX))
    const third = index.renditions[0]!.segments[2]!
    const rotating = rotatingOver(tfdtOf(spanOf(bytes, third)) / index.renditions[0]!.timescale)
    const init = await ran(initOf(index, "v0", undefined, fileOf(source), rotating))
    const scratch = mkdtempSync(join(tmpdir(), "jit-rotate-"))
    try {
      const file = join(scratch, "rotated.mp4")
      writeFileSync(file, Buffer.concat([init, await ran(segmentOf(index, "v0", 3, fileOf(source), rotating))]))
      const out = join(scratch, "out.mp4")
      execFileSync("mp4decrypt", ["--key", `1:${hexOf(key)}`, file, out], { stdio: ["ignore", "ignore", "ignore"] })
      assert.notDeepEqual(mdatOf(new Uint8Array(readFileSync(out))), mdatOf(spanOf(bytes, third)))
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

const whole = new Uint8Array(readFileSync(VIDEO_SIDX))

/**
 * Which layer noticed the short read moves with the reader we depend on, so what is pinned here is
 * our own account of it: any other error — a typo, a disposed source — is a different failure and
 * fails this assertion rather than passing as "it threw".
 */
const rejects = async (source: CustomSource, begin: number, end: number) => {
  const failure = await readRange(source, begin, end).then(() => undefined, (error: Error) => error)
  assert.isDefined(failure, `a read of ${end - begin + 1} bytes at ${begin} should not have succeeded`)
  assert.match(
    failure!.message,
    new RegExp(`^a read (of ${end - begin + 1} bytes )?at ${begin} `),
    "the range that could not be served is named by us, whichever layer refused it"
  )
}

describe("readRange", () => {
  it("reads any range of a source exactly, wherever it starts", async () => {
    const source = sourceOf(VIDEO_SIDX)
    for (const [begin, end] of [[0, 834], [911, 4424], [4425, 7506], [whole.length - 1, whole.length - 1]] as const) {
      assert.deepStrictEqual(await readRange(source, begin, end), whole.subarray(begin, end + 1), `${begin}-${end}`)
    }
  })

  it("never responds short: a source that cannot serve the range fails instead", async () => {
    await rejects(
      new CustomSource({
        getSize: () => Promise.resolve(whole.length),
        read: (start, end) => Promise.resolve(whole.subarray(start, Math.max(start, end - 64)))
      }),
      4425,
      7506
    )
    await rejects(
      new CustomSource({
        getSize: () => Promise.resolve(whole.length * 2),
        read: (start, end) => Promise.resolve(whole.subarray(start, Math.min(end, whole.length)))
      }),
      whole.length - 32,
      whole.length + 512
    )
    await rejects(
      new CustomSource({ getSize: () => Promise.resolve(whole.length), read: () => Promise.resolve(new Uint8Array(0)) }),
      100,
      200
    )
    await rejects(
      new CustomSource({
        getSize: () => Promise.resolve(whole.length),
        read: (start, end) => Promise.resolve(whole.subarray(start, end))
      }),
      whole.length - 8,
      whole.length + 64
    )
  })
})

/** PlayReady names a kid as a GUID, whose first three fields are little-endian. */
const guidOf = (id: Uint8Array) => Uint8Array.from([id[3]!, id[2]!, id[1]!, id[0]!, id[5]!, id[4]!, id[7]!, id[6]!, ...id.subarray(8)])

const psshIn = (init: Uint8Array) => {
  const moov = [...iterateIsobmffBoxes(init)].find(({ type }) => type === "moov")!
  return [...iterateIsobmffBoxes(init, moov.start + moov.headerSize, moov.start + moov.size)]
    .filter(({ type }) => type === "pssh")
    .map(({ size, start }) => init.subarray(start, start + size))
}

const systemIdOf = (box: Uint8Array) => parsePsshBoxContents(box.subarray(psshContentsOffset(box))).systemId

describe("pssh boxes in an encrypted init", () => {
  it("serves one pssh per signalled system, naming it and the kid, as the manifests signal them", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const source = files.renditions[0]!.source
    for (const scheme of ["cenc", "cbcs"] as const) {
      const protection = staticProtection({ scheme, kid, key, systems: ["clearkey", "widevine", "playready", "fairplay"] })
      const boxes = psshIn(await ran(initOf(index, "v0", undefined, fileOf(source), protection)))
      assert.deepStrictEqual(boxes.map(systemIdOf), [SYSTEM_ID.clearkey, SYSTEM_ID.widevine, SYSTEM_ID.playready].map((id) => id.replaceAll("-", "")))
      const [clearkey, widevine, playready] = boxes
      assert.deepStrictEqual(parsePsshBoxContents(clearkey!.subarray(psshContentsOffset(clearkey!))).keyIds, [hexOf(kid)])
      assert.include(hexOf(widevine!), hexOf(kid))
      assert.include(new TextDecoder("utf-16le").decode(playready!), Buffer.from(guidOf(kid)).toString("base64"))

      const mpd = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, protection }))
      const media = serializeManifest(mediaOf(index, "v0", { segments: "cmaf", protection }))
      for (const box of boxes) {
        assert.include(mpd, Buffer.from(box).toString("base64"), `the MPD signals another pssh than the init's ${systemIdOf(box)}`)
      }
      assert.include(media, Buffer.from(widevine!).toString("base64"), "the playlist signals another widevine pssh than the init's")
    }
  })

  it("serves no pssh when the protection signals no system", async () => {
    const files = videoFiles()
    const index = await indexed(files)
    const init = await ran(initOf(index, "v0", undefined, fileOf(files.renditions[0]!.source), staticProtection({ scheme: "cbcs", kid, key, systems: [] })))
    assert.isEmpty(psshIn(init))
  })
})
