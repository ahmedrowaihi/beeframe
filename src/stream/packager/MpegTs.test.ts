import { bytesOfHex, concat, hexOf } from "beeframe/base/Bytes"
import { createDecipheriv } from "node:crypto"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, Input, MPEG_TS } from "mediabunny"
import { type KeyPeriods, type Protection, sequenceIvOf, staticProtection } from "beeframe/packager/drm/Domain"
import { TS_TIMESTAMP_OFFSET } from "./Engine.ts"
import { serve } from "./Serve.ts"
import { responseOf, FILE_DEFAULTS, fixture, within } from "./fixtures/Served.ts"
import { type Stream, streamsOf } from "./Stream.ts"
import { pesTimesOf, pidOf, startsUnit } from "beeframe/ts"
import { cmafStartOf, decodable, decrypted, key, KEY_SERVER, keysOf, kid, protection, rotated, sectionOf, text, transportOf, tsCodecOf } from "./fixtures/Ts.ts"
import { packetsOf, payloadOf } from "beeframe/ts/fixtures/Packets"

const renditions = [
  fixture("cmaf-video-sidx.mp4"),
  fixture("cmaf-audio-sidx.mp4")
]

const dolby = [renditions[0]!, fixture("cmaf-ac3-sidx.mp4")]

const ts = (stream: Stream): Stream => ({ ...stream, segments: "ts" })

/**
 * Each stream twice where a test compares containers: `<name>` lists MPEG-TS, `<name>-cmaf` lists CMAF over
 * the same sources. A protected one is keyed by `stated` at every lookup, and names its key under
 * `KEY_SERVER` when `keyed`.
 */
const streamRuleOf = (stated: () => Protection, keyed: boolean) => {
  const protect = (tracks: ReadonlyArray<number>) => {
    const current = stated()
    return { ...current, keys: tracks.map((trackId) => ({ ...current.keys[0]!, trackId })) }
  }
  const locked = (keyedAs: string, files: ReadonlyArray<string>): Stream => {
    const sealed: Stream = { source: { files }, protection: protect }
    return keyed ? { ...sealed, keyUri: (named) => `${KEY_SERVER}${keyedAs}/${hexOf(named)}` } : sealed
  }
  const open = (files: ReadonlyArray<string>): Stream => ({ source: { files } })
  return streamsOf({
    "clear": ts(open(renditions)),
    "clear-cmaf": open(renditions),
    "locked": ts(locked("locked", renditions)),
    "locked-cmaf": locked("locked", renditions),
    "open": ts(open(renditions)),
    "dolby": ts(locked("dolby", dolby)),
    "dolby-open": ts(open(dolby)),
    "reordered": ts(open([fixture("cmaf-video-negative-offsets.mp4")]))
  })
}

const originOf = (keyed = false) => serve({ ...FILE_DEFAULTS, streamOf: streamRuleOf(() => protection, keyed) })

const WINDOW = "start=2.08&end=6.08"

const originWithKeys = (
  statedOf: () => Protection,
  keyed = true
) => serve({ ...FILE_DEFAULTS, streamOf: streamRuleOf(statedOf, keyed) })

/** Each PES's PTS and DTS on `pid`, the PTS again where it states no DTS. */
const timesOn = (ts: Uint8Array, pid: number) =>
  packetsOf(ts).filter((packet) => pidOf(packet, 0) === pid && startsUnit(packet, 0)).map((packet) => pesTimesOf(payloadOf(packet))!)

/** ISO/IEC 13818-1 2.4.3.5: packets on `pid` whose adaptation field carries a PCR. */
const pcrsOn = (ts: Uint8Array, pid: number) =>
  packetsOf(ts).filter((packet) => pidOf(packet, 0) === pid && (packet[3]! & 0x20) !== 0 && packet[4]! > 0 && (packet[5]! & 0x10) !== 0).length

describe("a finished stream listing MPEG-TS", () => {
  it("lists .ts segments with no EXT-X-MAP where the stream's HLS lists MPEG-TS, and CMAF behind one where it does not", () =>
    within(originOf(), async (origin) => {
      const master = text((await responseOf(origin, "clear", "master.m3u8")).body)
      assert.include(master, "v0/index.m3u8")
      assert.include(text((await responseOf(origin, "clear-cmaf", "master.m3u8")).body), "v0/index.m3u8")
      const media = await responseOf(origin, "clear", "v0/index.m3u8")
      assert.strictEqual(media.status, 200)
      const listed = text(media.body)
      assert.deepStrictEqual(listed.match(/^\d+\.ts$/gm), ["1.ts", "2.ts", "3.ts"])
      assert.notInclude(listed, "EXT-X-MAP")
      assert.notInclude(listed, ".m4s")
      assert.include(text((await responseOf(origin, "clear-cmaf", "v0/index.m3u8")).body), "#EXT-X-MAP:URI=\"init.mp4\"")
    }))

  it("serves a .ts segment as MPEG-TS whose PTS is TS_TIMESTAMP_OFFSET after where its CMAF segment starts", () =>
    within(originOf(), async (origin) => {
      for (const rendition of ["v0", "a0"]) {
        const ts = await responseOf(origin, "clear", `${rendition}/2.ts`)
        assert.strictEqual(ts.status, 200, text(ts.body))
        assert.strictEqual(ts.headers["content-type"], "video/mp2t")
        assert.include(ts.headers["cache-control"]!, "immutable")
        const transport = transportOf(ts.body)
        assert.isTrue(transport.whole, "every packet is 188 bytes opening on the sync byte")
        assert.strictEqual(transport.patTable, 0)
        assert.strictEqual(transport.pmtTable, 2)
        const start = await cmafStartOf(
          (await responseOf(origin, "clear", `${rendition}/init.mp4`)).body,
          (await responseOf(origin, "clear", `${rendition}/2.m4s`)).body
        )
        assert.isAbove(start, 1)
        assert.closeTo(transport.seconds!, start + TS_TIMESTAMP_OFFSET, 1 / 90_000 + 1e-9)
        const parsed = await tsCodecOf(ts.body)
        assert.strictEqual(parsed.format, MPEG_TS)
        assert.strictEqual(parsed.codec, rendition === "v0" ? "avc" : "aac")
      }
    }))

  /** `reordered` is the fork's own fragmented output: its first fragment states negative composition offsets and its second none, with no `cslg`. */
  it("serves .ts segments whose DTS runs on across them, never after its PTS nor a second before it, under a PCR on the video PID", () =>
    within(originOf(), async (origin) => {
      for (const name of ["clear", "reordered"]) {
        const times: Array<{ pts: number; dts: number }> = []
        for (const n of [1, 2, 3]) {
          const ts = (await responseOf(origin, name, `v0/${n}.ts`)).body
          const { pcrPid, streams } = pmtOf(ts)
          assert.strictEqual(pcrPid, streams[0]!.pid, name)
          assert.isAbove(pcrsOn(ts, pcrPid), 0, name)
          times.push(...timesOn(ts, streams[0]!.pid))
        }
        decodable(times)
      }
    }))

  it("addresses a .ts segment apart from the CMAF one, and keeps its bytes for the next request", () =>
    within(originOf(), async (origin) => {
      const ts = await responseOf(origin, "clear", "v0/2.ts")
      const cmaf = await responseOf(origin, "clear", "v0/2.m4s")
      assert.notStrictEqual(ts.headers.etag, cmaf.headers.etag)
      const again = await responseOf(origin, "clear", "v0/2.ts", { "if-none-match": ts.headers.etag! })
      assert.strictEqual(again.status, 304)
      assert.deepStrictEqual((await responseOf(origin, "clear", "v0/2.ts")).body, ts.body)
    }))

  it("refuses a protected stream whose HLS lists MPEG-TS when it states no key URI, rather than serve it clear", () =>
    within(originOf(), async (origin) => {
      for (const path of ["master.m3u8", "v0/index.m3u8", "v0/1.ts"]) {
        const refused = await responseOf(origin, "locked", path)
        assert.strictEqual(refused.status, 501, path)
        assert.include(text(refused.body), "ProtectedTs")
      }
      assert.strictEqual((await responseOf(origin, "locked-cmaf", "v0/index.m3u8")).status, 200)
    }))

  it("answers a file the locked stream does not hold as absent, before asking for its key URI", () =>
    within(originOf(), async (origin) => {
      for (const path of ["v9/1.ts", "v0/init.4.mp4"]) {
        const refused = await responseOf(origin, "locked", path)
        assert.strictEqual(refused.status, 404, `${path}: ${text(refused.body)}`)
      }
    }))

  it("states AES-128 on every protected .ts with the stream's key URI, its IV left to the media sequence number", () =>
    within(originOf(true), async (origin) => {
      const listed = text((await responseOf(origin, "locked", "v0/index.m3u8")).body)
      assert.deepStrictEqual(keysOf(listed), [1, 2, 3].map((n) => ({
        segment: `${n}.ts`,
        method: "AES-128",
        uri: `${KEY_SERVER}locked/${hexOf(kid)}`,
        iv: undefined
      })))
      assert.notInclude(listed, "SAMPLE-AES")
      assert.notInclude(listed, "EXT-X-MAP")
    }))

  it("serves a protected .ts that decrypts with the key and IV to MPEG-TS at its CMAF segment's PTS, TS_TIMESTAMP_OFFSET on", () =>
    within(originOf(true), async (origin) => {
      for (const rendition of ["v0", "a0"]) {
        const sealed = (await responseOf(origin, "locked", `${rendition}/2.ts`)).body
        assert.strictEqual(sealed.length % 16, 0)
        assert.isFalse(transportOf(sealed).whole, "the bytes served are not MPEG-TS until decrypted")
        const opened = decrypted(sealed, key, sequenceIvOf(2))
        const transport = transportOf(opened)
        assert.isTrue(transport.whole)
        assert.strictEqual(transport.patTable, 0)
        assert.strictEqual(transport.pmtTable, 2)
        const start = await cmafStartOf(
          (await responseOf(origin, "open", `${rendition}/init.mp4`)).body,
          (await responseOf(origin, "open", `${rendition}/2.m4s`)).body
        )
        assert.closeTo(transport.seconds!, start + TS_TIMESTAMP_OFFSET, 1 / 90_000 + 1e-9)
        assert.deepStrictEqual(opened, (await responseOf(origin, "open", `${rendition}/2.ts`)).body, "the clear remux of the same segment")
      }
    }))

  it("addresses a clear and an encrypted .ts of one segment apart, and keeps the encrypted one for the next request", () =>
    within(originOf(true), async (origin) => {
      const sealed = await responseOf(origin, "locked", "v0/2.ts")
      const clear = await responseOf(origin, "open", "v0/2.ts")
      assert.notStrictEqual(sealed.headers.etag, clear.headers.etag)
      assert.notDeepEqual(sealed.body, clear.body)
      assert.notStrictEqual(sealed.headers.etag, (await responseOf(origin, "locked", "v0/2.m4s")).headers.etag)
      assert.strictEqual((await responseOf(origin, "locked", "v0/2.ts", { "if-none-match": sealed.headers.etag! })).status, 304)
      assert.deepStrictEqual((await responseOf(origin, "locked", "v0/2.ts")).body, sealed.body)
    }))

  it("keys each .ts under the period in force at it, and a window's playlist links the same segments under the same keys", () =>
    within(originWithKeys(() => ({
      ...protection,
      keys: [{ trackId: 1, kid, key, keyPeriods: { by: "segment", periods: [{ kid, key, segment: 1 }, { kid: rotated, key: rotated, segment: 2 }] } }]
    })), async (origin) => {
      const listed = keysOf(text((await responseOf(origin, "locked", "v0/index.m3u8")).body))
      assert.deepStrictEqual(listed.map(({ uri }) => uri?.slice(-32)), [hexOf(kid), hexOf(rotated), hexOf(rotated)])
      assert.isTrue(transportOf(decrypted((await responseOf(origin, "locked", "v0/3.ts")).body, rotated, sequenceIvOf(3))).whole)
      assert.isTrue(transportOf(decrypted((await responseOf(origin, "locked", "v0/1.ts")).body, key, sequenceIvOf(1))).whole)
      const windowed = keysOf(text((await responseOf(origin, "locked", `v0/index.m3u8?${WINDOW}`)).body))
      assert.deepStrictEqual(windowed, listed.slice(1))
      const first = (await responseOf(origin, "locked", `v0/${windowed[0]!.segment}`)).body
      assert.deepStrictEqual(decrypted(first, rotated, sequenceIvOf(2)), (await responseOf(origin, "open", "v0/2.ts")).body)
    }))

  it("keys a windowed .ts under the period its decode time falls in, as its CMAF segment is", () =>
    within(originWithKeys(() => ({
      ...protection,
      keys: [{ trackId: 1, kid, key, keyPeriods: { by: "decode-time", periods: [{ kid, key, start: 0, duration: 4 }, { kid: rotated, key: rotated, start: 4, duration: 100 }] } }]
    })), async (origin) => {
      const listed = keysOf(text((await responseOf(origin, "locked", "v0/index.m3u8")).body))
      assert.deepStrictEqual(listed.map(({ uri }) => uri?.slice(-32)), [hexOf(kid), hexOf(kid), hexOf(rotated)])
      assert.deepStrictEqual(keysOf(text((await responseOf(origin, "locked", `v0/index.m3u8?${WINDOW}`)).body)), listed.slice(1))
      const third = (await responseOf(origin, "locked", "v0/3.ts")).body
      assert.deepStrictEqual(decrypted(third, rotated, sequenceIvOf(3)), (await responseOf(origin, "open", "v0/3.ts")).body)
      const cmaf = (await responseOf(origin, "locked", "v0/3.m4s")).body
      assert.isTrue(Buffer.from(cmaf).includes(Buffer.from(rotated)), "CMAF keys the same segment under the rotated key")
    }))

  it("keys a .ts by its decode time where a boundary falls inside the composition offset, as its CMAF segment is", () =>
    within(originWithKeys(() => ({
      ...protection,
      keys: [{ trackId: 1, kid, key, keyPeriods: { by: "decode-time", periods: [{ kid, key, start: 0, duration: 4.04 }, { kid: rotated, key: rotated, start: 4.04, duration: 100 }] } }]
    })), async (origin) => {
      const listed = keysOf(text((await responseOf(origin, "locked", "v0/index.m3u8")).body))
      assert.deepStrictEqual(listed.map(({ uri }) => uri?.slice(-32)), [hexOf(kid), hexOf(kid), hexOf(kid)])
      assert.deepStrictEqual(keysOf(text((await responseOf(origin, "locked", `v0/index.m3u8?${WINDOW}`)).body)), listed.slice(1))
      assert.deepStrictEqual(decrypted((await responseOf(origin, "locked", "v0/3.ts")).body, key, sequenceIvOf(3)), (await responseOf(origin, "open", "v0/3.ts")).body)
      assert.isFalse(Buffer.from((await responseOf(origin, "locked", "v0/3.m4s")).body).includes(Buffer.from(rotated)))
    }))

  it("refuses a .ts before the first period stated by segment, as it refuses the CMAF segment", () =>
    within(originWithKeys(() => ({
      ...protection,
      keys: [{ trackId: 1, kid, key, keyPeriods: { by: "segment", periods: [{ kid: rotated, key: rotated, segment: 2 }] } }]
    })), async (origin) => {
      for (const path of ["v0/index.m3u8", "v0/1.ts", "v0/1.m4s"]) {
        const refused = await responseOf(origin, "locked", path)
        assert.strictEqual(refused.status, 502, path)
        assert.include(text(refused.body), "No key period", path)
      }
    }))

  it("refuses a rotating CMAF playlist and MPD listing a segment before the first period, as it refuses the segment", () =>
    within(originWithKeys(() => ({
      ...protection,
      rotation: 4,
      keys: [{ trackId: 1, kid, key, keyPeriods: { by: "segment", periods: [{ kid: rotated, key: rotated, segment: 2 }] } }]
    })), async (origin) => {
      for (const path of ["v0/index.m3u8", "manifest.mpd", "v0/1.m4s"]) {
        const refused = await responseOf(origin, "locked-cmaf", path)
        assert.strictEqual(refused.status, 502, path)
        assert.include(text(refused.body), "No key period", path)
      }
    }))

  it("refuses a .ts outside the periods stated in decode time", () =>
    within(originWithKeys(() => ({
      ...protection,
      keys: [{ trackId: 1, kid, key, keyPeriods: { by: "decode-time", periods: [{ kid: rotated, key: rotated, start: 4, duration: 100 }] } }]
    })), async (origin) => {
      for (const path of ["v0/index.m3u8", "v0/1.ts"]) {
        const refused = await responseOf(origin, "locked", path)
        assert.strictEqual(refused.status, 502, path)
        assert.include(text(refused.body), "No key period", path)
      }
      assert.strictEqual((await responseOf(origin, "locked", "v0/3.ts")).status, 200)
    }))

  it("refuses periods in decode time that leave a gap, though no segment falls in it", () =>
    within(originWithKeys(() => ({
      ...protection,
      keys: [{ trackId: 1, kid, key, keyPeriods: { by: "decode-time", periods: [{ kid, key, start: 0, duration: 4 }, { kid: rotated, key: rotated, start: 4.01, duration: 100 }] } }]
    })), async (origin) => {
      const refused = await responseOf(origin, "locked", "v0/index.m3u8")
      assert.strictEqual(refused.status, 502)
      assert.include(text(refused.body), "each opening where the one before closes")
    }))

  it("serves clear .ts and every CMAF document and segment byte for byte and address for address whether a key URI is stated or not", async () => {
      const requested: ReadonlyArray<readonly [string, string]> = [
        ...["master.m3u8", "v0/index.m3u8", "v0/2.ts", "a0/1.ts"].map((path) => ["clear", path] as const),
        ...["master.m3u8", "manifest.mpd", "v0/index.m3u8", "v0/init.mp4", "v0/2.m4s"].map((path) => ["locked-cmaf", path] as const)
      ]
      const responsesOf = (keyed: boolean) =>
        within(originOf(keyed), async (origin) => {
          const responses = []
          for (const [name, path] of requested) responses.push(await responseOf(origin, name, path))
          return responses
        })
      const without = await responsesOf(false)
      const given = await responsesOf(true)
      without.forEach((response, at) => {
        assert.strictEqual(response.status, 200, requested[at]!.join(" "))
        assert.deepStrictEqual(given[at]!.body, response.body, requested[at]!.join(" "))
        assert.strictEqual(given[at]!.headers.etag, response.headers.etag, requested[at]!.join(" "))
      })
    })

  it("serves no .ts where a stream's HLS lists CMAF, and no part of a finished stream", () =>
    within(originOf(), async (origin) => {
      assert.strictEqual((await responseOf(origin, "clear-cmaf", "v0/1.ts")).status, 404)
      assert.strictEqual((await responseOf(origin, "clear", "v0/1.0.ts")).status, 404, "a finished stream has no parts")
    }))

  it("serves the MPD, inits and CMAF segments byte for byte and address for address whether the stream's HLS lists MPEG-TS or not", () =>
    within(originOf(), async (origin) => {
      for (const path of ["manifest.mpd", "v0/init.mp4", "a0/init.mp4", "v0/2.m4s"]) {
        const cmaf = await responseOf(origin, "clear-cmaf", path)
        const beside = await responseOf(origin, "clear", path)
        assert.strictEqual(cmaf.status, 200, path)
        assert.deepStrictEqual(beside.body, cmaf.body, path)
        assert.strictEqual(beside.headers.etag, cmaf.headers.etag, path)
      }
    }))
})

const kidOf = (uri: string | undefined) => bytesOfHex(uri!.slice(-32))!
const keyNamed = (named: Uint8Array) => (hexOf(named) === hexOf(kid) ? key : rotated)

describe("a windowed stream keyed on the stream's own timeline", () => {
  const periods = {
    "in decode time": { by: "decode-time", periods: [{ kid, key, start: 0, duration: 3 }, { kid: rotated, key: rotated, start: 3, duration: 100 }] },
    "by segment": { by: "segment", periods: [{ kid, key, segment: 1 }, { kid: rotated, key: rotated, segment: 3 }] }
  } satisfies Record<string, KeyPeriods>
  for (const [stated, rotating] of Object.entries(periods)) {
    const keyed = () => originWithKeys(() => ({
      ...staticProtection({ scheme: "cenc", kid, key, systems: ["clearkey"] }),
      keys: [{ trackId: 1, kid, key, keyPeriods: rotating }]
    }))

    it(`lists a window's .ts across a period stated ${stated} as the stream's own segments, each sealed under its key and its media sequence number`, () =>
      within(keyed(), async (origin) => {
        const media = text((await responseOf(origin, "locked", `v0/index.m3u8?${WINDOW}`)).body)
        const windowed = keysOf(media)
        assert.include(media, "#EXT-X-MEDIA-SEQUENCE:2")
        assert.deepStrictEqual(windowed, keysOf(text((await responseOf(origin, "locked", "v0/index.m3u8")).body)).slice(1))
        assert.deepStrictEqual(windowed.map(({ segment, uri }) => [segment, uri?.slice(-32)]), [["2.ts", hexOf(kid)], ["3.ts", hexOf(rotated)]])
        for (const [at, { segment, uri }] of windowed.entries()) {
          assert.deepStrictEqual(
            decrypted((await responseOf(origin, "locked", `v0/${segment}`)).body, keyNamed(kidOf(uri)), sequenceIvOf(at + 2)),
            (await responseOf(origin, "open", `v0/${segment}`)).body,
            segment
          )
        }
      }))
  }
})

describe("a finished stream restated from CMAF to MPEG-TS", () => {
  it("serves its HLS documents under other etags", () =>
    within(originOf(), async (origin) => {
      for (const path of ["master.m3u8", "v0/index.m3u8"]) {
        const tsEtag = (await responseOf(origin, "clear", path)).headers.etag
        assert.notStrictEqual(tsEtag, (await responseOf(origin, "clear-cmaf", path)).headers.etag, path)
      }
    }))
})

const IV = bytesOfHex("404142434445464748494a4b4c4d4e4f")!
const fairplay = staticProtection({ scheme: "cbcs", kid, key, iv: IV, systems: ["fairplay"] })
/** The same key and IV signalling no FairPlay, which the origin seals under AES-128 instead. */
const aes128Of = staticProtection({ scheme: "cbcs", kid, key, iv: IV, systems: ["clearkey"] })
const ascii = (bytes: Uint8Array) => String.fromCharCode(...bytes)

/** ISO/IEC 13818-1 2.4.4.8: the PMT's elementary streams, each with its descriptors, and whether one packet carries it whole. */
const pmtOf = (ts: Uint8Array) => {
  const packets = packetsOf(ts)
  const pat = sectionOf(packets.find((packet) => pidOf(packet, 0) === 0 && startsUnit(packet, 0))!)
  const onPid = packets.filter((packet) => pidOf(packet, 0) === (((pat[10]! & 0x1f) << 8) | pat[11]!))
  const section = sectionOf(onPid[0]!)
  const length = ((section[1]! & 0x0f) << 8) | section[2]!
  const streams: Array<{ type: number; pid: number; descriptors: Array<{ tag: number; body: Uint8Array }> }> = []
  for (let at = 12 + (((section[10]! & 0x0f) << 8) | section[11]!); at < 3 + length - 4;) {
    const info = ((section[at + 3]! & 0x0f) << 8) | section[at + 4]!
    const descriptors: Array<{ tag: number; body: Uint8Array }> = []
    for (let d = at + 5; d < at + 5 + info; d += 2 + section[d + 1]!) {
      descriptors.push({ tag: section[d]!, body: section.subarray(d + 2, d + 2 + section[d + 1]!) })
    }
    streams.push({ type: section[at]!, pid: ((section[at + 1]! & 0x1f) << 8) | section[at + 2]!, descriptors })
    at += 5 + info
  }
  return { table: section[0], pcrPid: ((section[8]! & 0x1f) << 8) | section[9]!, inOnePacket: 3 + length <= section.length && onPid.every((packet) => startsUnit(packet, 0)), streams }
}

/** Each PES on `pid`, its header taken off. */
const esOf = (ts: Uint8Array, pid: number) => {
  const units: Array<Array<Uint8Array>> = []
  for (const packet of packetsOf(ts)) {
    if (pidOf(packet, 0) !== pid || (packet[3]! & 0x10) === 0) continue
    if (startsUnit(packet, 0)) units.push([])
    units.at(-1)?.push(payloadOf(packet))
  }
  return units.map((parts) => {
    const pes = concat(...parts)
    return pes.subarray(9 + pes[8]!)
  })
}

/** ISO/IEC 14496-10 B.1: an Annex B stream's NAL units, emulation prevention taken out (7.4.1). */
const nalsOf = (es: Uint8Array) => {
  const starts: Array<number> = []
  for (let at = 0; at + 2 < es.length; at++) if (es[at] === 0 && es[at + 1] === 0 && es[at + 2] === 1) starts.push(at + 3)
  return starts.map((start, at) => {
    let end = at + 1 < starts.length ? starts[at + 1]! - 3 : es.length
    while (end > start && es[end - 1] === 0) end--
    const rbsp: Array<number> = []
    for (let i = start; i < end; i++) if (!(es[i] === 3 && i >= start + 2 && es[i - 1] === 0 && es[i - 2] === 0)) rbsp.push(es[i]!)
    return Uint8Array.from(rbsp)
  })
}

/** CBC under `under` over the 16-byte blocks of `bytes` at `blocks`, chained across them from the IV, in place. */
const decryptBlocks = (bytes: Uint8Array, blocks: ReadonlyArray<number>, under: Uint8Array) => {
  const decipher = createDecipheriv("aes-128-cbc", under, IV).setAutoPadding(false)
  const clear = decipher.update(concat(...blocks.map((at) => bytes.subarray(at, at + 16))))
  blocks.forEach((at, n) => bytes.set(clear.subarray(n * 16, n * 16 + 16), at))
  return bytes
}

/** Apple SAMPLE-AES 2.2.2: a slice NAL over 48 bytes keeps 32 clear, then one 16-byte block in ten is encrypted while more than 16 remain. */
const openedNal = (nal: Uint8Array, under: Uint8Array) => {
  const type = nal[0]! & 0x1f
  if ((type !== 1 && type !== 5) || nal.length <= 48) return nal
  const blocks: Array<number> = []
  for (let at = 32; nal.length - at > 16; at += 160) blocks.push(at)
  return decryptBlocks(nal.slice(), blocks, under)
}

/** ISO/IEC 13818-7 6.2: the ADTS frames an audio PES carries. */
const adtsOf = (es: Uint8Array) => {
  const frames: Array<Uint8Array> = []
  for (let at = 0; at + 7 <= es.length;) {
    const length = ((es[at + 3]! & 0x03) << 11) | (es[at + 4]! << 3) | (es[at + 5]! >> 5)
    frames.push(es.subarray(at, at + length))
    at += length
  }
  return frames
}

/** Apple SAMPLE-AES 2.3.2: after the ADTS header and a 16-byte clear leader, every whole block is encrypted. */
const openedAdts = (frame: Uint8Array, under: Uint8Array) => {
  const from = ((frame[1]! & 0x01) === 1 ? 7 : 9) + 16
  const blocks = Array.from({ length: Math.max(0, Math.floor((frame.length - from) / 16)) }, (_, n) => from + n * 16)
  return decryptBlocks(frame.slice(), blocks, under)
}

/** Every NAL unit or ADTS frame of a TS's one elementary stream as hex, opened under SAMPLE-AES with `under` when given. */
const unitsOf = (ts: Uint8Array, under: Uint8Array | undefined) => {
  const [stream] = pmtOf(ts).streams
  const video = stream!.type === 0x1b || stream!.type === 0xdb
  return esOf(ts, stream!.pid).flatMap((es) => (video ? nalsOf(es) : adtsOf(es))).map((unit) => {
    if (under === undefined) return hexOf(unit)
    return hexOf(video ? openedNal(unit, under) : openedAdts(unit, under))
  })
}

const audioSpecificConfigOf = async (init: Uint8Array, segment: Uint8Array) => {
  const input = new Input({ source: new BufferSource(concat(init, segment)), formats: ALL_FORMATS })
  try {
    const description = (await (await input.getPrimaryAudioTrack())!.getDecoderConfig())?.description
    if (description === undefined) return new Uint8Array()
    if (ArrayBuffer.isView(description)) return new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    return new Uint8Array(description)
  } finally {
    input.dispose()
  }
}

const FairPlayTs = () => originWithKeys(() => fairplay)

describe("a FairPlay stream listing MPEG-TS", () => {
  it("states SAMPLE-AES on every .ts with the skd: URI and the protection's IV, in FairPlay's key format", () =>
    within(FairPlayTs(), async (origin) => {
      const listed = text((await responseOf(origin, "locked", "v0/index.m3u8")).body)
      const line = `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://${hexOf(kid)}",IV=0x${hexOf(IV)},KEYFORMATVERSIONS="1",KEYFORMAT="com.apple.streamingkeydelivery"`
      assert.deepStrictEqual(listed.split("\n").filter((each) => each.startsWith("#EXT-X-KEY")), [line], "one key, in force at every segment")
      assert.deepStrictEqual(keysOf(listed).map(({ method, segment }) => [segment, method]), [["1.ts", "SAMPLE-AES"], ["2.ts", "SAMPLE-AES"], ["3.ts", "SAMPLE-AES"]])
      assert.notInclude(listed, "EXT-X-MAP")
    }))

  it("signals SAMPLE-AES in a PMT of one packet: 0xDB with zavc, 0xCF with aacd and the apad zaac audio setup", () =>
    within(FairPlayTs(), async (origin) => {
      const video = pmtOf((await responseOf(origin, "locked", "v0/2.ts")).body)
      assert.strictEqual(video.table, 2)
      assert.isTrue(video.inOnePacket)
      assert.deepStrictEqual(video.streams.map(({ descriptors, type }) => [type, descriptors.map(({ body, tag }) => [tag, ascii(body)])]), [
        [0xdb, [[0x0f, "zavc"]]]
      ])

      const audio = pmtOf((await responseOf(origin, "locked", "a0/2.ts")).body)
      assert.strictEqual(audio.table, 2)
      assert.isTrue(audio.inOnePacket)
      assert.deepStrictEqual(audio.streams.map(({ descriptors, type }) => [type, descriptors.map(({ tag }) => tag)]), [[0xcf, [0x0f, 0x05]]])
      const [privateData, registration] = audio.streams[0]!.descriptors
      assert.strictEqual(ascii(privateData!.body), "aacd")
      const asc = await audioSpecificConfigOf(
        (await responseOf(origin, "open", "a0/init.mp4")).body,
        (await responseOf(origin, "open", "a0/2.m4s")).body
      )
      const setup = registration!.body
      assert.strictEqual(ascii(setup.subarray(0, 4)), "apad")
      assert.strictEqual(ascii(setup.subarray(4, 8)), "zaac")
      assert.deepStrictEqual([...setup.subarray(8, 11)], [0x00, 0x00, 0x01], "priming 0, version 1")
      assert.strictEqual(setup[11], asc.length)
      assert.deepStrictEqual(setup.subarray(12), asc)

      for (const [rendition, type] of [["v0", 0x1b], ["a0", 0x0f]] as const) {
        const clear = pmtOf((await responseOf(origin, "open", `${rendition}/2.ts`)).body)
        assert.deepStrictEqual(clear.streams.map((stream) => [stream.type, stream.descriptors.length]), [[type, 0]], rendition)
      }
    }))

  it("encrypts each slice NAL and AAC frame in the mux, which open under Apple's rules to the clear remux's", () =>
    within(FairPlayTs(), async (origin) => {
      for (const rendition of ["v0", "a0"]) {
        const sealed = (await responseOf(origin, "locked", `${rendition}/2.ts`)).body
        const clear = (await responseOf(origin, "open", `${rendition}/2.ts`)).body
        assert.isTrue(transportOf(sealed).whole, `${rendition}: SAMPLE-AES leaves the transport stream readable`)
        assert.strictEqual(transportOf(sealed).seconds, transportOf(clear).seconds)
        const units = unitsOf(clear, undefined)
        assert.isAbove(units.length, 1)
        assert.notDeepEqual(unitsOf(sealed, undefined), units, `${rendition} went out clear`)
        assert.deepStrictEqual(unitsOf(sealed, key), units, rendition)
      }
    }))

  it("names a rotated key by skd://<kid> and muxes each .ts under the period in force at it", () =>
    within(originWithKeys(() => ({
      ...fairplay,
      keys: [{ trackId: 1, kid, key, keyPeriods: { by: "segment", periods: [{ kid, key, segment: 1 }, { kid: rotated, key: rotated, segment: 2 }] } }]
    })), async (origin) => {
      const listed = keysOf(text((await responseOf(origin, "locked", "v0/index.m3u8")).body))
      assert.deepStrictEqual(listed.map(({ uri }) => uri), [`skd://${hexOf(kid)}`, `skd://${hexOf(rotated)}`, `skd://${hexOf(rotated)}`])
      for (const [n, under] of [[1, key], [3, rotated]] as const) {
        const sealed = (await responseOf(origin, "locked", `v0/${n}.ts`)).body
        assert.deepStrictEqual(unitsOf(sealed, under), unitsOf((await responseOf(origin, "open", `v0/${n}.ts`)).body, undefined), `${n}.ts`)
      }
    }))

  it("addresses AES-128 and SAMPLE-AES .ts and playlists of one key apart from each other and from the clear", () => {
    let signalled = false
    return within(originWithKeys(() => (signalled ? fairplay : aes128Of)), async (origin) => {
      const sealed = await responseOf(origin, "locked", "v0/2.ts")
      const sealedListed = text((await responseOf(origin, "locked", "v0/index.m3u8")).body)
      signalled = true
      const muxed = await responseOf(origin, "locked", "v0/2.ts")
      const muxedListed = text((await responseOf(origin, "locked", "v0/index.m3u8")).body)
      const clear = await responseOf(origin, "open", "v0/2.ts")
      assert.include(sealedListed, "METHOD=AES-128")
      assert.include(muxedListed, "METHOD=SAMPLE-AES")
      assert.isFalse(transportOf(sealed.body).whole)
      assert.isTrue(transportOf(muxed.body).whole)
      assert.notDeepEqual(muxed.body, clear.body)
      assert.strictEqual(new Set([sealed.headers.etag, muxed.headers.etag, clear.headers.etag]).size, 3)
    })
  })

  it("refuses an AC-3 track under SAMPLE-AES with SourceUnsupported, and serves it clear and over CMAF", () =>
    within(FairPlayTs(), async (origin) => {
      const refused = await responseOf(origin, "dolby", "a0/1.ts")
      assert.strictEqual(refused.status, 501)
      assert.include(text(refused.body), "SourceUnsupported")
      assert.strictEqual((await responseOf(origin, "dolby", "v0/1.ts")).status, 200)
      assert.strictEqual((await responseOf(origin, "dolby-open", "a0/1.ts")).status, 200)
      assert.strictEqual((await responseOf(origin, "dolby", "a0/1.m4s")).status, 200)
    }))

  it("refuses a protection that signals FairPlay under cenc, on every manifest and segment", () =>
    within(originWithKeys(() => staticProtection({ scheme: "cenc", kid, key, systems: ["fairplay"] })), async (origin) => {
      for (const path of ["master.m3u8", "v0/index.m3u8", "manifest.mpd", "v0/1.ts", "v0/1.m4s"]) {
        const response = await responseOf(origin, "locked", path)
        assert.strictEqual(response.status, 502, path)
        assert.include(text(response.body), "FairPlay decrypts cbcs only", path)
      }
    }))

  it("refuses a scheme HLS states no method for, which a host's rule may state at runtime", async () => {
    for (const scheme of ["cbc1", "cens"]) {
      await within(originWithKeys(() => Object.assign(staticProtection({ scheme: "cbcs", kid, key, systems: ["widevine"] }), { scheme })), async (origin) => {
        const response = await responseOf(origin, "locked", "v0/index.m3u8")
        assert.strictEqual(response.status, 502, scheme)
        assert.include(text(response.body), `HLS states no method for the ${scheme} scheme`)
      })
    }
  })
})

describe("a stream that states SAMPLE-AES without FairPlay, listing MPEG-TS", () => {
  const identity = { ...aes128Of, sampleAes: true }
  const SampleAesTs = () => originWithKeys(() => identity)

  it("states SAMPLE-AES on every .ts with the stream's key URI and the protection's IV, in no key format", () =>
    within(SampleAesTs(), async (origin) => {
      const listed = text((await responseOf(origin, "locked", "v0/index.m3u8")).body)
      const line = `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="${KEY_SERVER}locked/${hexOf(kid)}",IV=0x${hexOf(IV)}`
      assert.deepStrictEqual(listed.split("\n").filter((each) => each.startsWith("#EXT-X-KEY")), [line])
      assert.deepStrictEqual(keysOf(listed).map(({ method, segment }) => [segment, method]), [["1.ts", "SAMPLE-AES"], ["2.ts", "SAMPLE-AES"], ["3.ts", "SAMPLE-AES"]])
    }))

  it("encrypts each slice NAL and AAC frame in the mux, which open under that key to the clear remux's", () =>
    within(SampleAesTs(), async (origin) => {
      for (const rendition of ["v0", "a0"]) {
      const sealed = (await responseOf(origin, "locked", `${rendition}/2.ts`)).body
      const units = unitsOf((await responseOf(origin, "open", `${rendition}/2.ts`)).body, undefined)
      assert.isTrue(transportOf(sealed).whole, rendition)
      assert.notDeepEqual(unitsOf(sealed, undefined), units, `${rendition} went out clear`)
      assert.deepStrictEqual(unitsOf(sealed, key), units, rendition)
      }
    }))

  it("refuses it with ProtectedTs when the stream states no key URI", () =>
    within(originWithKeys(() => identity, false), async (origin) => {
      for (const path of ["v0/index.m3u8", "v0/1.ts"]) {
      const refused = await responseOf(origin, "locked", path)
      assert.strictEqual(refused.status, 501, path)
      assert.include(text(refused.body), "ProtectedTs")
      }
    }))
})
