import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { type Protection, sequenceIvOf, staticProtection } from "beeframe/packager/drm/Domain"
import { staticKeys } from "beeframe/packager/drm/Keys"
import { afterAll, assert, describe, it } from "vitest"
import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  FilePathSource,
  Input,
  iterateIsobmffBoxes,
  Mp4OutputFormat,
  Output,
  sourcesAligned,
  wmPaceInfoBox,
  type WmPaceInfo
} from "mediabunny"
import { createDecipheriv } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { WM_PACE_INFO } from "./serve/Route.ts"
import { type Origin as Serving, serve, type ServeOptions } from "./Serve.ts"
import { type Origin, responseOf, FILE_DEFAULTS, fileFetch, fixture, within } from "./fixtures/Served.ts"
import { SOURCE_CACHE_BYTES, type Stream, type StreamRule, streamsOf } from "./Stream.ts"

const KEY = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const protection = staticProtection({
  scheme: "cenc",
  kid: bytesOfHex("101112131415161718191a1b1c1d1e1f")!,
  key: KEY,
  systems: ["clearkey"]
})

const catalogue = streamsOf({
  t1: {
    source: {
      files: [
        fixture("cmaf-video-sidx.mp4"),
        fixture("cmaf-audio-sidx.mp4")
      ]
    }
  }
})

const originWith = (overrides: Partial<ServeOptions>) => serve({ ...FILE_DEFAULTS, ...overrides, streamOf: catalogue })

/**
 * A real variant is byte-range aligned with the neutral content — ETSI TS 104 002 requires it so one
 * manifest and one `sidx` serve either — so it is the same file with marked bytes changed, never a
 * different encode. A fixture of a different resolution would be a misaligned variant, and the origin
 * would read the neutral segment index's byte ranges out of it and serve the right length of wrong bytes.
 * So each variant here is the neutral file with bytes changed inside its NAL units, every box left
 * alone: `A` flips slice data past the header, where a mark goes, `D` zeroes the slice headers
 * themselves, `E` is `A` with the slice headers of its third segment alone zeroed, and `F` overwrites
 * every slice's length prefix — each keeps every range and leaves something a decoder cannot read.
 */
const variantDir = mkdtempSync(join(tmpdir(), "origin-variant-"))
afterAll(() => rmSync(variantDir, { recursive: true, force: true }))
const neutralBytes = readFileSync(new URL(fixture("cmaf-video-sidx.mp4")))
const SLICE_HEADER = 16

/** A NAL unit: its length prefix at `at`, its end, and which segment's `mdat` holds it, from 0. */
interface Nal {
  readonly at: number
  readonly end: number
  readonly segment: number
  readonly slice: boolean
}

const nalsIn = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer)
  const nals: Array<Nal> = []
  let segment = 0
  for (const box of iterateIsobmffBoxes(bytes)) {
    if (box.type !== "mdat") continue
    for (let at = box.start + box.headerSize; at < box.start + box.size; at += 4 + view.getUint32(at)) {
      const type = bytes[at + 4]! & 0x1f
      nals.push({ at, end: at + 4 + view.getUint32(at), segment, slice: type === 1 || type === 5 })
    }
    segment += 1
  }
  return nals
}

const variantOf = (name: string, patch: (bytes: Uint8Array, nal: Nal) => void) => {
  const bytes = Uint8Array.from(neutralBytes)
  for (const nal of nalsIn(bytes)) if (nal.slice) patch(bytes, nal)
  const at = join(variantDir, name)
  writeFileSync(at, bytes)
  return pathToFileURL(at).href
}

const flipped = (bytes: Uint8Array, { at, end }: Nal) => {
  for (let i = at + 4 + SLICE_HEADER; i < end; i++) bytes[i]! ^= 0xff
}
const zeroed = (bytes: Uint8Array, { at, end }: Nal) => bytes.fill(0, at + 5, Math.min(end, at + 13))

const alignedVariant = variantOf("A.mp4", flipped)
const brokenVariant = variantOf("D.mp4", zeroed)
const lateBrokenVariant = variantOf("E.mp4", (bytes, nal) => {
  flipped(bytes, nal)
  if (nal.segment === 2) zeroed(bytes, nal)
})
const misframedVariant = variantOf("F.mp4", (bytes, { at }) => new DataView(bytes.buffer).setUint32(at, 0x00ffffff))

/** The neutral fixture or a variant of it, its packets rewritten as one non-fragmented MP4 with its `moov` last. */
const progressiveOf = async (name: "neutral" | "A" | "D") => {
  const from = { neutral: fixture("cmaf-video-sidx.mp4"), A: alignedVariant, D: brokenVariant }[name]
  const input = new Input({ source: new BufferSource(readFileSync(new URL(from))), formats: ALL_FORMATS })
  const track = await input.getPrimaryVideoTrack()
  const codec = await track?.getCodec()
  const decoderConfig = await track?.getDecoderConfig()
  if (track == null || codec == null || decoderConfig == null) throw new Error(`${from} has no video track to rewrite`)
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target })
  const source = new EncodedVideoPacketSource(codec)
  output.addVideoTrack(source)
  await output.start()
  let first = true
  for await (const packet of new EncodedPacketSink(track).packets()) {
    await source.add(packet, first ? { decoderConfig } : undefined)
    first = false
  }
  await output.finalize()
  input.dispose()
  if (target.buffer === null) throw new Error(`nothing was written for ${name}`)
  const at = join(variantDir, `progressive-${name}.mp4`)
  writeFileSync(at, new Uint8Array(target.buffer))
  return pathToFileURL(at).href
}
const PROGRESSIVE = { neutral: await progressiveOf("neutral"), A: await progressiveOf("A"), D: await progressiveOf("D") }

/**
 * A deployment's rule: `A` is the aligned variant above, `B` is a sub-path this origin does not hold,
 * `C` is the dangerous case — a different encode, so its offsets do not match the neutral
 * segment index's, which a publisher who re-encodes a variant instead of patching one produces — and `D`,
 * `E` and `F` are aligned with a bitstream that does not decode, everywhere, from segment 3, and in its
 * NAL framing. `G` is `A` under a name only the counting test requests, since tests here run
 * concurrently and its checks are counted per variant.
 */
const VARIANTS = {
  A: alignedVariant,
  C: fixture("cmaf-video-180-sidx.mp4"),
  D: brokenVariant,
  E: lateBrokenVariant,
  F: misframedVariant,
  G: alignedVariant
} satisfies Record<string, string>

/** What a stream states beside its files: whether it is protected and under what, and whether its HLS lists MPEG-TS. */
interface Stated {
  readonly protect: boolean
  readonly segments?: "ts"
  readonly under?: Protection
}

const streamOver = ({ protect, segments, under = protection }: Stated, files: ReadonlyArray<string>): Stream => {
  const stream: Stream = segments === undefined ? { source: { files } } : { source: { files }, segments }
  if (!protect) return stream
  return { ...stream, protection: (tracks, period) => staticKeys(under)("t1", tracks, period), keyUri: (kid) => `https://keys.example/${hexOf(kid)}` }
}

const ruleOver = (stated: Stated, neutral: string, variants: Record<string, string>): StreamRule => ({ name, variant }) => {
  if (name !== "t1") return undefined
  if (variant === "B") return undefined
  const file = variant === "" ? neutral : variants[variant]
  if (file === undefined) return undefined
  return streamOver(stated, [file])
}
const ruleOf = (stated: Stated = { protect: false }) => ruleOver(stated, fixture("cmaf-video-sidx.mp4"), VARIANTS)

const publishing = () => originWith({ variants: [{ variant: 0, subPath: "A" }, { variant: 1, subPath: "B" }] })

const varyingOver = (rule: StreamRule, sourceCacheBytes: number, fetch = fileFetch) =>
  serve({
    ...FILE_DEFAULTS,
    fetch,
    variants: ["A", "B", "C", "D", "E", "F", "G", "H"].map((subPath, variant) => ({ variant, subPath })),
    progressiveSegmentSeconds: 2,
    sourceCacheBytes,
    streamOf: rule
  })
const varying = () => varyingOver(ruleOf(), SOURCE_CACHE_BYTES)

/** Each request through an origin of its own, so none answers from what another left behind. */
const servedOn = (originOf: () => Serving, path: string) => within(originOf(), (origin) => responseOf(origin, "t1", path))

const served = (origin: Origin, path: string) => responseOf(origin, "t1", path)

/**
 * ETSI TS 104 002 5.5.4.1 addresses an A/B origin as three entry points — `WMPaceInfo` and one
 * sub-path per variant — so a variant is a path dimension rather than a rendition or a stream. Reading
 * it off the front is what keeps `RequestedFile` free of it.
 */
describe("a variant sub-path", () => {
  it("is read off the front only when the origin publishes it, so unpublished paths mean what they did", () =>
    within(publishing(), async (origin) => {
      assert.strictEqual((await served(origin, "A/v0/1.m4s")).status, 200)
      assert.strictEqual((await served(origin, "v0/1.m4s")).status, 200)
      assert.strictEqual((await served(origin, "master.m3u8")).status, 200)
      assert.strictEqual((await served(origin, "C/v0/1.m4s")).status, 404)
    }))
})

describe("what a variant costs the cache", () => {
  /**
   * Two variants carry different bytes under one content key, so they cannot share a cache address.
   * This asserts the addresses differ, not that the bytes do: resolving a variant's own sources is not
   * built yet, so today both paths serve the neutral media under distinct etags.
   */
  it("addresses a variant's manifest apart from the neutral one's", () =>
    within(publishing(), async (origin) => {
      const neutral = await served(origin, "master.m3u8")
      const a = await served(origin, "A/master.m3u8")
      const b = await served(origin, "B/master.m3u8")
      assert.strictEqual(neutral.status, 200)
      assert.strictEqual(a.status, 200)
      assert.notStrictEqual(a.headers.etag, neutral.headers.etag, "a variant served under the neutral address would be served the wrong bit")
      assert.notStrictEqual(a.headers.etag, b.headers.etag, "and the two variants would be served each other's")
    }))

  it("addresses a variant's segment apart from the neutral one's", () =>
    within(publishing(), async (origin) => {
      const neutral = await served(origin, "v0/1.m4s")
      const a = await served(origin, "A/v0/1.m4s")
      assert.strictEqual(neutral.status, 200)
      assert.strictEqual(a.status, 200)
      assert.notStrictEqual(a.headers.etag, neutral.headers.etag)
    }))

  it("leaves every path addressed as it was when no variant is published", () =>
    within(originWith({}), async (origin) => {
      const before = await served(origin, "master.m3u8")
      const named = await served(origin, "A/master.m3u8")
      assert.strictEqual(before.status, 200)
      assert.strictEqual(named.status, 404, "A is not a rendition and not a published variant, so it addresses nothing")
    }))
})

describe("whose bytes a variant path serves", () => {
  it("serves the variant's own media, not the neutral content's", async () => {
      const neutral = await servedOn(varying, "v0/1.m4s")
      const a = await servedOn(varying, "A/v0/1.m4s")
      assert.strictEqual(neutral.status, 200)
      assert.strictEqual(a.status, 200)
      assert.strictEqual(a.body.length, neutral.body.length, "an aligned variant has the same length, which is what one sidx requires")
      assert.notDeepEqual(a.body, neutral.body, "the variant was served the neutral content's bytes, so its mark was never served")
    })

  /**
   * ETSI TS 104 002 5.5.4.1: a variant the origin does not hold shall be served from an available
   * one. A device that gets an error gets a black screen, so losing one segment's mark is the better
   * failure — but it must be visible, which is why it is logged rather than silent.
   */
  it("serves a variant it does not hold from the neutral content rather than refusing", async () => {
      const neutral = await servedOn(varying, "v0/1.m4s")
      const b = await servedOn(varying, "B/v0/1.m4s")
      assert.strictEqual(b.status, 200, "a missing variant must not become a black screen")
      assert.deepStrictEqual(b.body, neutral.body, "and what it falls back to is the neutral content")
    })

  it("keeps one manifest for every variant, since a variant is byte-range aligned with the neutral content", async () => {
      const neutral = await servedOn(varying, "master.m3u8")
      const a = await servedOn(varying, "A/master.m3u8")
      assert.deepStrictEqual(
        new TextDecoder().decode(a.body),
        new TextDecoder().decode(neutral.body),
        "a variant's manifest must list what the neutral one lists, or one sidx cannot serve both"
      )
    })
})

/**
 * The failure this guards is silent: a variant the origin reads at the neutral segment index's byte ranges
 * responds with the right length of wrong bytes, status 200, nothing logged by the media stack: a 180p fixture
 * against a 90p neutral serves 3514 bytes either way, and only a byte comparison shows the difference.
 */
describe("a variant that is not byte-range aligned", () => {
  it("is served from the neutral content rather than with the right length of wrong bytes", async () => {
      const neutral = await servedOn(varying, "v0/1.m4s")
      const c = await servedOn(varying, "C/v0/1.m4s")
      assert.strictEqual(c.status, 200, "refusing it would be a black screen, which 5.5.4.1 rules out")
      assert.deepStrictEqual(c.body, neutral.body, "a misaligned variant was served, so a player got undecodable bytes")
    })

  it("still serves an aligned variant, so the guard is not refusing every variant", async () => {
      const neutral = await servedOn(varying, "v0/1.m4s")
      const a = await servedOn(varying, "A/v0/1.m4s")
      assert.notDeepEqual(a.body, neutral.body)
    })
})

/**
 * Alignment is all a layout can say, so a patch that destroys the slice headers and keeps every range
 * reads as aligned: on a clear stream only the segment's own check stands between it and a player.
 */
describe("an aligned variant whose slice headers do not parse", () => {
  it("is served from the neutral content on a clear stream", async () => {
      const neutral = await servedOn(varying, "v0/1.m4s")
      const d = await servedOn(varying, "D/v0/1.m4s")
      assert.strictEqual(d.status, 200)
      assert.deepStrictEqual(d.body, neutral.body, "an undecodable variant was served to a clear stream")
    })

  it("leaves an aligned variant that parses served as its own", async () => {
      const neutral = await servedOn(varying, "v0/1.m4s")
      const a = await servedOn(varying, "A/v0/1.m4s")
      assert.notDeepEqual(a.body, neutral.body)
    })
})

describe("a variant checked segment by segment", () => {
  const bytesOn = (path: string) => servedOn(varying, path).then(({ body }) => body)

  it("serves a segment broken past the first from the neutral content, and its good segments as its own", async () => {
      for (const n of [1, 2]) {
        const own = await bytesOn(`E/v0/${n}.m4s`)
        assert.deepStrictEqual(own, await bytesOn(`A/v0/${n}.m4s`), `segment ${n} decodes, so it is the variant's to serve`)
        assert.notDeepEqual(own, await bytesOn(`v0/${n}.m4s`), `segment ${n} was served from the neutral content`)
      }
      assert.deepStrictEqual(
        await bytesOn("E/v0/3.m4s"),
        await bytesOn("v0/3.m4s"),
        "segment 3's slice headers do not parse, and it was served to a clear stream"
      )
    })

  it("serves a variant whose NAL length prefixes are destroyed from the neutral content", async () => {
      for (const n of [1, 2, 3]) {
        const f = await servedOn(varying, `F/v0/${n}.m4s`)
        assert.strictEqual(f.status, 200)
        assert.deepStrictEqual(f.body, await bytesOn(`v0/${n}.m4s`), `segment ${n}'s NAL framing is destroyed, and it was served`)
      }
    })

  const remuxing = () => varyingOver(ruleOf({ protect: false, segments: "ts" }), SOURCE_CACHE_BYTES)

  it("remuxes a variant's MPEG-TS segment only if it decodes", async () => {
      const ts = (path: string) => servedOn(remuxing, path).then(({ body }) => body)
      assert.notDeepEqual(await ts("E/v0/1.ts"), await ts("v0/1.ts"), "a good variant segment was remuxed from the neutral content")
      assert.deepStrictEqual(await ts("E/v0/3.ts"), await ts("v0/3.ts"), "an undecodable segment was remuxed into TS and served")
      assert.deepStrictEqual(await ts("F/v0/1.ts"), await ts("v0/1.ts"), "a misframed segment was remuxed into TS and served")
    })

  const sealedTs = () => varyingOver(ruleOf({ protect: true, segments: "ts" }), SOURCE_CACHE_BYTES)

  it("seals a protected variant's MPEG-TS segment under AES-128, remuxed from the variant only if it decodes", async () => {
      const opened = (path: string, n: number) =>
        servedOn(sealedTs, path).then((response) => {
          const decipher = createDecipheriv("aes-128-cbc", KEY, sequenceIvOf(n))
          return new Uint8Array([...decipher.update(response.body), ...decipher.final()])
        })
      const clear = (path: string) => servedOn(remuxing, path).then(({ body }) => body)
      assert.deepStrictEqual(await opened("E/v0/1.ts", 1), await clear("E/v0/1.ts"), "a good variant segment was not sealed from its own remux")
      assert.deepStrictEqual(await opened("E/v0/3.ts", 3), await clear("v0/3.ts"), "an undecodable segment was not served from the neutral content's")
    })

  const fairplay = staticProtection({ scheme: "cbcs", kid: bytesOfHex("101112131415161718191a1b1c1d1e1f")!, key: KEY, systems: ["fairplay"] })
  const sampleAesTs = () => varyingOver(ruleOf({ protect: true, segments: "ts", under: fairplay }), SOURCE_CACHE_BYTES)

  it("muxes a FairPlay variant's MPEG-TS segment under SAMPLE-AES, from the variant only if it decodes", async () => {
      const sealed = (path: string) => servedOn(sampleAesTs, path).then(({ body }) => body)
      const clear = (path: string) => servedOn(remuxing, path).then(({ body }) => body)
      const good = await sealed("E/v0/1.ts")
      assert.isTrue(Buffer.from(good.subarray(0, 376)).includes("zavc"), "the PMT signals SAMPLE-AES")
      assert.notDeepEqual(good, await clear("E/v0/1.ts"), "a good variant segment went out clear")
      assert.notDeepEqual(good, await sealed("v0/1.ts"), "a good variant segment was muxed from the neutral content")
      assert.deepStrictEqual(await sealed("E/v0/3.ts"), await sealed("v0/3.ts"), "an undecodable segment was not served from the neutral content's")
    })

  const sealing = () => varyingOver(ruleOf({ protect: true }), SOURCE_CACHE_BYTES)

  // The real encryptor reads the slice headers, so a protected segment is checked by encrypting it once.
  it("serves a protected stream's undecodable segment from the neutral content's, encrypted", async () => {
      const sealed = (path: string) => servedOn(sealing, path).then(({ body }) => body)
      assert.notDeepEqual(await sealed("E/v0/1.m4s"), await sealed("v0/1.m4s"), "a good variant segment was encrypted from the neutral content")
      assert.deepStrictEqual(await sealed("E/v0/3.m4s"), await sealed("v0/3.m4s"), "an undecodable segment was encrypted and served")
      assert.deepStrictEqual(await sealed("F/v0/2.m4s"), await sealed("v0/2.m4s"), "a misframed segment was encrypted and served")
    })

  const progressing = () => varyingOver(ruleOver({ protect: false }, PROGRESSIVE.neutral, { A: PROGRESSIVE.A, D: PROGRESSIVE.D }), SOURCE_CACHE_BYTES)

  // A progressive variant names no byte range: each segment is written from it, and the written one is what is checked.
  it("checks a progressive variant's written segments, serving the good ones as its own", async () => {
      const written = (path: string) => servedOn(progressing, path).then(({ body }) => body)
      for (const n of [1, 2]) {
        assert.notDeepEqual(await written(`A/v0/${n}.m4s`), await written(`v0/${n}.m4s`), `progressive segment ${n} lost its mark`)
        assert.deepStrictEqual(await written(`D/v0/${n}.m4s`), await written(`v0/${n}.m4s`), `an undecodable progressive segment ${n} was served`)
      }
    })

  const variantBytes = readFileSync(new URL(alignedVariant))
  const second = nalsIn(variantBytes).filter(({ segment }) => segment === 1)
  const secondAt = second[0]!.at
  const secondEnd = second.at(-1)!.end
  const watching = (url: string, seen: () => void) => (request: Request) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "")
    if (request.url === url && range !== null && Number(range[1]) < secondEnd && Number(range[2]) + 1 > secondAt) seen()
    return fileFetch(request)
  }
  let failing = false
  const FLAKY = `${alignedVariant}?flaky`
  const flaky: StreamRule = (requested) =>
    requested.variant === "A" ? streamOver({ protect: false }, [FLAKY]) : ruleOf()(requested)
  const hiccuping = varyingOver(flaky, 0, watching(FLAKY, () => {
    if (failing) throw new Error("the bucket hiccuped")
  }))

  // A read that fails says nothing about the bytes, so it is neither served an immutable stand-in nor remembered.
  // No source cache, so the segment's read reaches `watching` (fileFetch, with the aligned variant under a query
  // `fileFetch` ignores seen first by `seen`) rather than what an earlier read kept.
  it("fails a variant segment it could not read rather than serving the neutral content for good", () =>
    within(hiccuping, async (origin) => {
      const request = (path: string) => responseOf(origin, "t1", path)
      assert.strictEqual((await request("A/v0/1.m4s")).status, 200)
      failing = true
      const hiccup = await request("A/v0/2.m4s")
      failing = false
      assert.strictEqual(hiccup.status, 502, "a failed read was treated as if the variant's bytes were bad")
      assert.notDeepEqual(
        (await request("A/v0/2.m4s")).body,
        (await request("v0/2.m4s")).body,
        "a read that failed once was remembered as a segment that does not decode"
      )
    }))

  const LAYOUT = `${alignedVariant}?layout`
  const unreadable = (failFirst: { value: boolean }): typeof fileFetch => (request) => {
    if (request.url === LAYOUT && failFirst.value && request.headers.get("range") !== "bytes=0-0") {
      return Promise.reject(new Error("the bucket hiccuped"))
    }
    return fileFetch(request)
  }
  const layoutFailing = { value: false }
  const layoutRule: StreamRule = (requested) =>
    requested.variant === "A" ? streamOver({ protect: false }, [LAYOUT]) : ruleOf()(requested)

  it("serves the neutral content uncached while a variant's layout cannot be read, and the variant once it can", () =>
    within(varyingOver(layoutRule, 0, unreadable(layoutFailing)), async (origin) => {
      const request = (path: string) => responseOf(origin, "t1", path)
      layoutFailing.value = true
      const neutral = await request("A/v0/1.m4s")
      layoutFailing.value = false
      assert.strictEqual(neutral.status, 200)
      assert.strictEqual(neutral.headers["cache-control"], "no-store")
      assert.isUndefined(neutral.headers.etag)
      assert.deepStrictEqual(neutral.body, (await request("v0/1.m4s")).body)
      const variant = await request("A/v0/1.m4s")
      assert.notStrictEqual(variant.headers["cache-control"], "no-store")
      assert.isDefined(variant.headers.etag)
      assert.notDeepEqual(variant.body, neutral.body, "the retry served the variant's bytes")
    }))

  const countingOver = (stated: Stated) => {
    const counted = { reads: 0 }
    const COUNTED = `${alignedVariant}?counted`
    const rule: StreamRule = (requested) =>
      requested.variant === "H" ? streamOver(stated, [COUNTED]) : ruleOf(stated)(requested)
    const origin = varyingOver(rule, 0, watching(COUNTED, () => {
      counted.reads += 1
    }))
    return { counted, origin }
  }
  // `H` is `A` behind a reader counting what reaches segment 2's `mdat`, with no source cache, so a read the
  // library would answer from one still reaches it.
  it("reads a variant segment once per request", async () => {
    const cases = [
      { name: "a clear CMAF", stated: { protect: false }, ext: "m4s" },
      { name: "a protected CMAF", stated: { protect: true }, ext: "m4s" },
      { name: "a clear MPEG-TS", stated: { protect: false, segments: "ts" }, ext: "ts" },
      { name: "a protected MPEG-TS", stated: { protect: true, segments: "ts" }, ext: "ts" }
    ] satisfies ReadonlyArray<{ readonly name: string; readonly stated: Stated; readonly ext: string }>
    for (const { ext, name, stated } of cases) {
      const { counted, origin: counting } = countingOver(stated)
      await within(counting, async (origin) => {
        const request = (n: number) => responseOf(origin, "t1", `H/v0/${n}.${ext}`)
        assert.strictEqual((await request(1)).status, 200)
        const reads = counted.reads
        const first = await request(2)
        assert.strictEqual(first.status, 200)
        assert.strictEqual(counted.reads - reads, 1, `${name} segment's first request read its bytes ${counted.reads - reads} times`)
        const readOnce = counted.reads
        assert.deepStrictEqual((await request(2)).body, first.body)
        assert.strictEqual(counted.reads - readOnce, 1, `${name} segment's second request read its bytes ${counted.reads - readOnce} times`)
      })
    }
  })
})

/**
 * The alignment verdict, through the library's own layouts. There is nothing of ours left to hold it
 * against: the check is the format's own, through `variantLayoutOf`, which reads a
 * rendition's structure by seeking box headers. What this pins instead is that the fixtures mean what they claim —
 * the patched and the broken variants are aligned and the re-encode is not — since every fallback test
 * rests on it.
 */
describe("the alignment verdict", () => {
  const alignedWith = (variant: string) =>
    sourcesAligned(new FilePathSource(fileURLToPath(fixture("cmaf-video-sidx.mp4"))), new FilePathSource(fileURLToPath(variant)))

  // Each comparison opens its sources afresh, since `sourcesAligned` disposes what it reads.
  it("reads the patched and the broken variant as aligned and a different encode as not", async () => {
    const same = await alignedWith(alignedVariant)
    assert.strictEqual(same.aligned, true, `the patched variant reads as misaligned: ${same.reason}`)

    for (const broken of [brokenVariant, lateBrokenVariant, misframedVariant]) {
      const verdict = await alignedWith(broken)
      assert.strictEqual(verdict.aligned, true, `${broken} reads as misaligned, so its test proves the wrong guard: ${verdict.reason}`)
    }

    const other = await alignedWith(fixture("cmaf-video-180-sidx.mp4"))
    assert.strictEqual(other.aligned, false, "a different encode reads as aligned, so the fallback tests prove nothing")
    assert.notInclude(other.reason, "disposed", "the verdict is about a closed source, not the encode")
  })
})

/**
 * The sidecar an edge reads to learn which bit a segment carries. The pace info comes out of the media
 * — the embedder writes it there — so the fixture is a rendition with a `wmpi` box prepended to each of
 * its segments, built with the library's own writer rather than hand-rolled bytes. The box is top-level
 * and belongs in front of the first `moof`: prepended to the file, it no longer opens with `ftyp`. The fixture
 * without a `sidx` is the one patched, since inserting bytes would invalidate a `sidx`'s offsets.
 */
describe("the WMPaceInfo sidecar", () => {
  /** Read as a stranger reads interchange: each assertion below states the shape it relies on. */
  const sidecarIn = (text: string) => JSON.parse(text)

  const marked = (() => {
    const source = new Uint8Array(readFileSync(new URL(fixture("cmaf-video-nosidx.mp4"))))
    const moof = [...iterateIsobmffBoxes(source)].find((box) => box.type === "moof")
    if (moof === undefined) throw new Error("the fixture holds no moof to describe")
    const box = wmPaceInfoBox({ watermarked: true, variant: 0, position: 3, firstPart: true, partCount: 2 } satisfies WmPaceInfo)
    const whole = new Uint8Array(source.length + box.length)
    whole.set(source.subarray(0, moof.start), 0)
    whole.set(box, moof.start)
    whole.set(source.subarray(moof.start), moof.start + box.length)
    const at = join(variantDir, "paced.mp4")
    writeFileSync(at, whole)
    return pathToFileURL(at).href
  })()

  const pacing = () => serve({
    ...FILE_DEFAULTS,
    variants: [{ variant: 0, subPath: "a" }, { variant: 1, subPath: "b" }],
    streamOf: streamsOf({ t1: { source: { files: [marked] } } })
  })

  const pacedBy = (path: string) =>
    within(pacing(), (origin) => responseOf(origin, "t1", path))

  // The sidecar is decoded rather than narrowed: it is interchange, so the test reads it as a stranger would.
  it("responds to the edge with the segment's pace info and every variant's sub-path", async () => {
      const response = await pacedBy(`${WM_PACE_INFO}/v0/1.m4s`)
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers["content-type"], "application/json")
      const sidecar = sidecarIn(new TextDecoder().decode(response.body))
      assert.strictEqual(sidecar.segmentType, "discrete")
      assert.deepStrictEqual([...sidecar.variantSubPaths], [{ variant: 0, subPath: "a" }, { variant: 1, subPath: "b" }])
      assert.deepStrictEqual([...sidecar.segments].map((each) => each.segmentRegex), ["^1\\.m4s$"])
      assert.deepStrictEqual(sidecar.segments[0]!.WMPaceInfoObject, { version: 1, iswm: true, variant: 0, pos: 3, firstpart: true, nbpart: 2 })
    })

  it("answers a pace request for a Smooth Streaming fragment or manifest with 404: the sidecar describes CMAF segments", async () => {
      const manifest = new TextDecoder().decode((await pacedBy("index.ism/Manifest")).body)
      const fragment = `index.ism/QualityLevels(${/Bitrate="(\d+)"/.exec(manifest)![1]})/Fragments(video=${/<c [^>]*t="(\d+)"/.exec(manifest)![1]})`
      assert.strictEqual((await pacedBy(fragment)).status, 200)
      assert.deepStrictEqual([(await pacedBy(`${WM_PACE_INFO}/${fragment}`)).status, (await pacedBy(`${WM_PACE_INFO}/index.ism/Manifest`)).status], [404, 404])
    })

  it("names only the segment requested, so an edge cannot be sent to the wrong one", async () => {
      const named = new RegExp(sidecarIn(new TextDecoder().decode((await pacedBy(`${WM_PACE_INFO}/v0/1.m4s`)).body)).segments[0]!.segmentRegex)
      assert.isTrue(named.test("1.m4s"))
      assert.isFalse(named.test("11.m4s"))
      assert.isFalse(named.test("1.m4s.bak"))
    })

  it("is the edge's entry point whether or not any variant is published", () =>
    within(serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ t1: { source: { files: [marked] } } }) }), async (origin) => {
      const response = await responseOf(origin, "t1", `${WM_PACE_INFO}/v0/1.m4s`)
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers["content-type"], "application/json")
    }))

  it("is never cached, since it is the edge's own read and not a document a CDN may keep", async () => {
      const response = await pacedBy(`${WM_PACE_INFO}/v0/1.m4s`)
      assert.strictEqual(response.headers["cache-control"], "no-store")
    })

  it("refuses a request for anything but a segment, which is all a pace info describes", async () => {
      const response = await pacedBy(`${WM_PACE_INFO}/master.m3u8`)
      assert.strictEqual(response.status, 404)
    })
})
