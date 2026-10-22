import { createDecipheriv } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { iterateIsobmffBoxes, serializeManifest } from "mediabunny"
import { ran } from "beeframe/gen/Testing"
import { sequenceIvOf, staticProtection, uuidOf } from "beeframe/packager/drm/Domain"
import { type CryptoPeriod, cryptoPeriodOf, forTracks, KEY_ROTATION_SECONDS, type KeyRule } from "beeframe/packager/drm/Keys"
import { SERVE_DEFAULTS, serve } from "./Serve.ts"
import { SYSTEM_CLOCK } from "beeframe/gen/Gen"
import type { LiveChannel, LiveSource } from "./LiveSource.ts"
import { FILE_DEFAULTS, fixture } from "./fixtures/Served.ts"
import { LIVE_MANIFESTS, type Stream, streamsOf } from "./Stream.ts"
import { fileOf, indexOf, initOf, type SegmentIndex } from "./Engine.ts"
import { PLAIN_WRITING, PROGRESSIVE_SEGMENT_SECONDS } from "./Progressive.ts"
import { protectionOf } from "./serve/Keys.ts"
import { hlsMediaOf, SERVE_NAMING } from "./Manifest.ts"
import { AD_MARKERS } from "./Markers.ts"
import { FilePathSource, type SourceRef } from "mediabunny"
import { fileURLToPath } from "node:url"

const VIDEO = fixture("cmaf-video-sidx.mp4")
const AUDIO = fixture("cmaf-audio-sidx.mp4")
const ROTATION = 4

/** Period `index`'s kid and key: distinct per period, and the same every time it is asked. */
const periodKey = (index: number) => ({
  kid: bytesOfHex(`${(0x10 + index).toString(16)}1112131415161718191a1b1c1d1e1f`)!,
  key: bytesOfHex(`${(0x20 + index).toString(16)}2122232425262728292a2b2c2d2e2f`)!
})

const rotatingInto = (asked: Array<CryptoPeriod | null>): KeyRule => (_, tracks, period) => {
  asked.push(period)
  return forTracks(staticProtection({ scheme: "cbcs", ...periodKey(period?.index ?? 0), systems: ["widevine"] }), tracks)
}

const streamOf = (more: Partial<Stream> = {}, asked: Array<CryptoPeriod | null> = []): Stream => ({
  source: { files: [VIDEO, AUDIO] },
  protection: (tracks, period) => rotatingInto(asked)("t", tracks, period),
  keyRotationSeconds: ROTATION,
  keyUri: (kid) => `https://keys.example/${hexOf(kid)}`,
  ...more
})

const served = async (stream: Stream, read: (get: (path: string) => Promise<Uint8Array>) => Promise<void>) => {
  const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ t: stream }) })
  try {
    await read(async (path) => {
      const response = await origin.fetch(new Request(`http://origin.test/t/${path}`))
      assert.strictEqual(response.status, 200, path)
      return new Uint8Array(await response.arrayBuffer())
    })
  } finally {
    await origin.close()
  }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** Each segment's URI with the EXT-X-KEY lines in force over it. */
const keyedSegmentsOf = (playlist: string) => {
  const keyed: Array<{ readonly uri: string; readonly keys: ReadonlyArray<string> }> = []
  let keys: Array<string> = []
  let fresh = true
  for (const line of playlist.split("\n")) {
    if (line.startsWith("#EXT-X-KEY:")) {
      if (!fresh) keys = []
      keys.push(line)
      fresh = true
    } else if (line !== "" && !line.startsWith("#")) {
      keyed.push({ uri: line, keys })
      fresh = false
    }
  }
  return keyed
}

/** Segment `n`'s crypto period, read off the playlist's EXTINFs. */
const periodsOfPlaylist = (playlist: string) => {
  let at = 0
  const periods = new Map<number, number>()
  for (const [, duration, uri] of playlist.matchAll(/#EXTINF:([\d.]+),\n([^\n]+)/g)) {
    periods.set(Number(/(\d+)\.(m4s|ts)$/.exec(uri!)![1]), cryptoPeriodOf(at, ROTATION).index)
    at += Number(duration)
  }
  return periods
}

/** mp4decrypt keys a track by its `tenc` and never reads `seig`, so the init it is given states the key under test. */
const decrypted = (init: Uint8Array, segment: Uint8Array, key: Uint8Array) => {
  const scratch = mkdtempSync(join(tmpdir(), "rotation-"))
  try {
    writeFileSync(join(scratch, "in.mp4"), Buffer.concat([init, segment]))
    execFileSync("mp4decrypt", ["--key", `1:${hexOf(key)}`, join(scratch, "in.mp4"), join(scratch, "out.mp4")], { stdio: "ignore" })
    return mdatOf(new Uint8Array(readFileSync(join(scratch, "out.mp4"))))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

const mdatOf = (bytes: Uint8Array) => {
  for (const box of iterateIsobmffBoxes(bytes)) if (box.type === "mdat") return bytes.subarray(box.start + box.headerSize, box.start + box.size)
  return new Uint8Array()
}

const moofChildren = (bytes: Uint8Array) => {
  const moof = [...iterateIsobmffBoxes(bytes)].find(({ type }) => type === "moof")!
  return [...iterateIsobmffBoxes(bytes, moof.start + moof.headerSize, moof.start + moof.size)].map(({ type }) => type)
}

const carries = (bytes: Uint8Array, kid: Uint8Array) => Buffer.from(bytes).includes(Buffer.from(kid))

describe("cryptoPeriodOf", () => {
  it("numbers each span of the interval from zero, a start on a boundary opening the next", () => {
    assert.deepStrictEqual(cryptoPeriodOf(0, 300), { index: 0, start: 0, duration: 300 })
    assert.deepStrictEqual(cryptoPeriodOf(299.9, 300), { index: 0, start: 0, duration: 300 })
    assert.deepStrictEqual(cryptoPeriodOf(300, 300), { index: 1, start: 300, duration: 300 })
    assert.deepStrictEqual(cryptoPeriodOf(599.9999999, 300).index, 2, "a boundary missed by float error is still the boundary")
    assert.strictEqual(KEY_ROTATION_SECONDS, 300)
  })
})

describe("key rotation over a finished stream", () => {
  it("asks the key rule once per crypto period the stream spans, by index and start", async () => {
    const asked: Array<CryptoPeriod | null> = []
    await served(streamOf({}, asked), async (get) => {
      const playlist = text(await get("v0/index.m3u8"))
      const spanned = new Set(periodsOfPlaylist(playlist).values())
      const indexes = [...new Set(asked.map((period) => period?.index))]
      assert.isAbove(spanned.size, 1, "the fixture spans more than one crypto period")
      assert.deepStrictEqual(indexes, [...spanned])
      assert.deepStrictEqual(asked.find((period) => period?.index === 1), { index: 1, start: ROTATION, duration: ROTATION })
    })
  })

  it("asks once with no period when the stream states no rotation, as before", async () => {
    const asked: Array<CryptoPeriod | null> = []
    const { keyRotationSeconds: _, ...plain } = streamOf({}, asked)
    await served(plain, async (get) => {
      await get("v0/index.m3u8")
      assert.deepStrictEqual([...new Set(asked)], [null])
    })
  })

  it("writes each period's EXT-X-KEY where the key changes in a CMAF media playlist, naming that period's kid", async () => {
    await served(streamOf(), async (get) => {
      const playlist = text(await get("v0/index.m3u8"))
      const periods = periodsOfPlaylist(playlist)
      const keyed = keyedSegmentsOf(playlist)
      for (const { keys, uri } of keyed) {
        const n = Number(/(\d+)\.m4s$/.exec(uri)![1])
        const { kid } = periodKey(periods.get(n)!)
        assert.lengthOf(keys, 1, uri)
        assert.include(keys[0], `KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"`)
        assert.include(Buffer.from(keys[0]!.match(/base64,([^"]+)/)![1]!, "base64").toString("hex"), hexOf(kid), uri)
      }
      const changes = playlist.split("\n").filter((line) => line.startsWith("#EXT-X-KEY")).length
      assert.strictEqual(changes, new Set(periods.values()).size, "one EXT-X-KEY per change, not one per segment")
    })
  })

  it("encrypts each segment under its own period's key, which mp4decrypt reads back to the clear bytes, and no other key does", async () => {
    let clear: Map<number, Uint8Array> = new Map()
    await served({ source: { files: [VIDEO, AUDIO] } }, async (get) => {
      const playlist = text(await get("v0/index.m3u8"))
      clear = new Map(await Promise.all([...periodsOfPlaylist(playlist).keys()].map(async (n) => [n, mdatOf(await get(`v0/${n}.m4s`))] as const)))
    })
    const inits: Array<Uint8Array> = []
    for (const index of [0, 1]) {
      const under = forTracks(staticProtection({ scheme: "cbcs", ...periodKey(index), systems: ["widevine"] }), [1])
      await served({ source: { files: [VIDEO, AUDIO] }, protection: () => under }, async (get) => {
        inits.push(await get("v0/init.mp4"))
      })
    }
    await served(streamOf(), async (get) => {
      const periods = periodsOfPlaylist(text(await get("v0/index.m3u8")))
      const init = await get("v0/init.mp4")
      assert.isTrue(carries(init, periodKey(0).kid), "the init's tenc states the first period")
      const one = [...periods].find(([, period]) => period === 1)![0]
      for (const n of [2, one]) {
        const own = periodKey(periods.get(n)!)
        const other = periodKey(1 - periods.get(n)!)
        const segment = await get(`v0/${n}.m4s`)
        assert.isTrue(moofChildren(segment).length > 0 && carries(segment, own.kid), `segment ${n} names its period's kid in a seig group`)
        const period = periods.get(n)!
        assert.deepStrictEqual(decrypted(inits[period]!, segment, own.key), clear.get(n), `segment ${n} under its own key`)
        assert.notDeepEqual(decrypted(inits[1 - period]!, segment, other.key), clear.get(n), `segment ${n} under another key`)
      }
    })
  })

  it("names every segment's kid in a seig group, the first period's too, so an init held from an earlier window still decrypts it", async () => {
    await served(streamOf(), async (get) => {
      const first = await get("v0/2.m4s")
      const traf = [...iterateIsobmffBoxes(first)].find(({ type }) => type === "moof")!
      assert.isTrue(Buffer.from(first.subarray(traf.start, traf.start + traf.size)).includes("seig"))
      assert.isTrue(carries(first, periodKey(0).kid))
    })
  })

  it("signals the first period in the MPD and names each later one in its segments' seig groups", async () => {
    await served(streamOf(), async (get) => {
      const mpd = text(await get("manifest.mpd"))
      assert.include(mpd, `cenc:default_KID="${uuidOf(periodKey(0).kid)}"`)
      const periods = periodsOfPlaylist(text(await get("v0/index.m3u8")))
      const later = [...periods].find(([, period]) => period === 1)![0]
      assert.isTrue(carries(await get(`v0/${later}.m4s`), periodKey(1).kid))
    })
  })

  it("carries the period's pssh in each rotated segment's moof, as DASH-IF IOP v5 Part 6 rotates keys in band", async () => {
    await served(streamOf(), async (get) => {
      const periods = periodsOfPlaylist(text(await get("v0/index.m3u8")))
      const later = [...periods].find(([, period]) => period === 1)![0]
      const children = moofChildren(await get(`v0/${later}.m4s`))
      assert.deepStrictEqual(children, ["mfhd", "traf", "pssh"])
    })
  })

  it("seals each MPEG-TS segment under AES-128 with its period's key, its EXT-X-KEY changing where the key does", async () => {
    const clear = new Map<number, Uint8Array>()
    await served({ source: { files: [VIDEO, AUDIO] }, segments: "ts" }, async (get) => {
      for (const n of periodsOfPlaylist(text(await get("v0/index.m3u8"))).keys()) clear.set(n, await get(`v0/${n}.ts`))
    })
    await served(streamOf({ segments: "ts" }), async (get) => {
      const playlist = text(await get("v0/index.m3u8"))
      const periods = periodsOfPlaylist(playlist)
      for (const { keys, uri } of keyedSegmentsOf(playlist)) {
        const n = Number(/(\d+)\.ts$/.exec(uri)![1])
        const own = periodKey(periods.get(n)!)
        assert.deepStrictEqual(keys, [`#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/${hexOf(own.kid)}"`], uri)
        const decipher = createDecipheriv("aes-128-cbc", own.key, sequenceIvOf(n))
        const sealed = await get(`v0/${n}.ts`)
        assert.deepStrictEqual(new Uint8Array(Buffer.concat([decipher.update(sealed), decipher.final()])), clear.get(n), uri)
      }
      assert.strictEqual(playlist.split("\n").filter((line) => line.startsWith("#EXT-X-KEY")).length, new Set(periods.values()).size)
    })
  })
})

/** A dropped ref is collected and takes its source with it. */
const refs: Array<SourceRef> = []

describe("key rotation over MSS", () => {
  it("is refused, since one ProtectionHeader states the whole presentation's key", async () => {
    const stream = streamOf({ protection: (tracks, period) => forTracks(staticProtection({ scheme: "cenc", ...periodKey(period?.index ?? 0), systems: ["playready"] }), tracks) })
    const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ t: stream }) })
    try {
      const refused = await origin.fetch(new Request("http://origin.test/t/index.ism/Manifest"))
      assert.strictEqual(refused.status, 501)
      assert.include(await refused.text(), "cannot rotate")
    } finally {
      await origin.close()
    }
  })
})

describe("key rotation over a sliding window", () => {
  const windowed = async () => {
    const source = new FilePathSource(fileURLToPath(VIDEO))
    refs.push(source.ref())
    const whole = await ran(indexOf({ name: "t", renditions: [{ id: "v0", kind: "video", source }] }, PROGRESSIVE_SEGMENT_SECONDS, PLAIN_WRITING))
    const rendition = whole.renditions[0]!
    const from = rendition.segments.findIndex(({ start }) => cryptoPeriodOf(start, ROTATION).index === 1)
    const window: SegmentIndex = { ...whole, renditions: [{ ...rendition, segments: rendition.segments.slice(from) }] }
    const protection = await ran(protectionOf(streamOf(), window))
    return { source, window, protection: protection!, rendition: window.renditions[0]! }
  }

  it("opens the window's playlist with the key of its first segment, and its init states that key", async () => {
    const { protection, rendition, source, window } = await windowed()
    const playlist = serializeManifest(hlsMediaOf(window, rendition, {
      segments: "cmaf", protection, live: undefined, partial: undefined, naming: SERVE_NAMING, file: undefined, epoch: undefined, targetDuration: undefined, markers: AD_MARKERS, reports: [], start: null
    }))
    const first = keyedSegmentsOf(playlist)[0]!
    assert.include(Buffer.from(first.keys[0]!.match(/base64,([^"]+)/)![1]!, "base64").toString("hex"), hexOf(periodKey(1).kid))
    const signalled = [...playlist.matchAll(/base64,([^"]+)/g)].map(([, pssh]) => Buffer.from(pssh!, "base64").toString("hex"))
    assert.isFalse(signalled.some((pssh) => pssh.includes(hexOf(periodKey(0).kid))), "no key of a period the window has left is listed")
    const init = await ran(initOf(window, "v0", undefined, fileOf(source), protection))
    assert.isTrue(carries(init, periodKey(1).kid) && !carries(init, periodKey(0).kid))
  })
})

const NOW = 1_800_000_000_000

/** A pushed window whose six 2 s segments open at 8 s: crypto periods 2, 2, 3, 3, 4 and 4 of 4 s each, the next segment opening period 5; `slid` segments later, as the next refresh lists it. */
const liveSource = (slid = 0): LiveSource => {
  const channel: LiveChannel = {
    index: {
      stream: "ch",
      renditions: [{
        id: "v0",
        kind: "video",
        trackId: 1,
        timescale: 90_000,
        init: { _tag: "AtUrl", url: "https://store.example/init.mp4", range: null },
        codecs: "avc1.64000b",
        bandwidth: 14_056,
        width: 160,
        height: 90,
        language: null,
        segments: [20, 21, 22, 23, 24, 25].map((first, at) => ({ n: first + slid, at: at + slid })).map(({ at, n }) => ({
          n,
          start: 8 + 2 * at,
          duration: 2,
          decodeTime: (8 + 2 * at) * 90_000,
          location: { _tag: "AtUrl" as const, url: `${n}.m4s`, range: null }
        }))
      }]
    },
    edge: { availabilityStartTime: NOW - 18_000, minimumUpdatePeriod: 2, timeShiftBufferDepth: 12 },
    target: 2,
    partTarget: 0,
    heardAt: NOW,
    keyOf: (_, n) => `seg-${n}`,
    initKeyOf: () => "init",
    pushedAtOf: () => 1,
    qualityOf: () => null,
    initPushedAtOf: () => 1,
    partialOf: () => undefined,
    partsOf: () => []
  }
  const window = { revision: 1, passedThrough: false, listed: () => channel }
  return { window: async () => window, latestWindow: async () => window, bytesOf: async () => undefined, objectOf: async () => undefined }
}

describe("key rotation over a live channel", () => {
  const liveServed = async (more: Partial<Stream>, read: (get: (path: string) => Promise<string>) => Promise<void>) => {
    const asked: Array<CryptoPeriod | null> = []
    const stream = streamOf({ source: { live: liveSource(), manifests: { ...LIVE_MANIFESTS, lowLatency: false } }, ...more }, asked)
    const origin = serve({ ...SERVE_DEFAULTS, clock: { ...SYSTEM_CLOCK, now: () => NOW }, fetch: () => Promise.reject(new Error("no source bytes are read")), streamOf: streamsOf({ ch: stream }) })
    try {
      await read(async (path) => {
        const response = await origin.fetch(new Request(`http://origin.test/ch/${path}`))
        assert.strictEqual(response.status, 200, path)
        return response.text()
      })
    } finally {
      await origin.close()
    }
    return asked
  }

  it("asks only for the periods the window spans and the one its next segment opens in, and lists each where its key opens", async () => {
    const asked = await liveServed({}, async (get) => {
      const keyed = keyedSegmentsOf(await get("v0/index.m3u8"))
      const kids = keyed.map(({ keys }) => /base64,([^"]+)/.exec(keys[0]!)![1]!).map((pssh) => Buffer.from(pssh, "base64").toString("hex"))
      assert.deepStrictEqual(keyed.map(({ uri }) => uri), ["20.m4s", "21.m4s", "22.m4s", "23.m4s", "24.m4s", "25.m4s"])
      for (const [at, period] of [2, 2, 3, 3, 4, 4].entries()) assert.include(kids[at], hexOf(periodKey(period).kid), keyed[at]!.uri)
      assert.include(await get("manifest.mpd"), `cenc:default_KID="${uuidOf(periodKey(2).kid)}"`, "the MPD opens with the window's first key")
    })
    assert.deepStrictEqual([...new Set(asked.map((period) => period?.index))], [2, 3, 4, 5])
  })

  it("names each period's key URI over MPEG-TS, the window opening with its first segment's", async () => {
    await liveServed({ segments: "ts" }, async (get) => {
      const keyed = keyedSegmentsOf(await get("v0/index.m3u8"))
      assert.deepStrictEqual(keyed.map(({ keys }) => keys), [2, 2, 3, 3, 4, 4].map((period) => [`#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/${hexOf(periodKey(period).kid)}"`]))
    })
  })
})

/** Each Period of an MPD: its `@id`, its `@start` in seconds, the `cenc:default_KID` its sets state and the media it lists. */
const periodsIn = (mpd: string) =>
  mpd.split("<Period").slice(1).map((period) => ({
    id: /^[^>]*\bid="([^"]+)"/.exec(period)![1]!,
    start: Number(/^[^>]*\bstart="PT([\d.]+)S"/.exec(period)?.[1] ?? 0),
    kids: [...new Set([...period.matchAll(/cenc:default_KID="([^"]+)"/g)].map(([, kid]) => kid))],
    first: Number(/<SegmentURL media="v0\/(\d+)\.m4s"/.exec(period)?.[1] ?? /startNumber="(\d+)"/.exec(period)?.[1])
  }))

const DRM_KEY_ROTATION = { periodTriggers: ["drm-key-rotation"] } as const

describe("DRM_KEY_ROTATION Periods", () => {
  it("writes one Period per crypto period of a finished stream, each signalling its own key, whose segments decrypt under it", async () => {
    const inits: Array<Uint8Array> = []
    for (const index of [0, 1, 2]) {
      const under = forTracks(staticProtection({ scheme: "cbcs", ...periodKey(index), systems: ["widevine"] }), [1])
      await served({ source: { files: [VIDEO, AUDIO] }, protection: () => under }, async (get) => {
        inits.push(await get("v0/init.mp4"))
      })
    }
    const clear = new Map<number, Uint8Array>()
    await served({ source: { files: [VIDEO, AUDIO] } }, async (get) => {
      for (const n of periodsOfPlaylist(text(await get("v0/index.m3u8"))).keys()) clear.set(n, mdatOf(await get(`v0/${n}.m4s`)))
    })
    await served(streamOf(DRM_KEY_ROTATION), async (get) => {
      const playlist = text(await get("v0/index.m3u8"))
      const spanned = [...new Set(periodsOfPlaylist(playlist).values())]
      const periods = periodsIn(text(await get("manifest.mpd")))
      assert.deepStrictEqual(periods.map(({ start }) => start), spanned.map((index) => index * ROTATION), "a Period opens where each crypto period does")
      for (const [at, { first, kids }] of periods.entries()) {
        const index = spanned[at]!
        assert.deepStrictEqual(kids, [uuidOf(periodKey(index).kid)], `Period ${at} signals its own key`)
        const segment = await get(`v0/${first}.m4s`)
        assert.deepStrictEqual(decrypted(inits[index]!, segment, periodKey(index).key), clear.get(first), `Period ${at}'s first segment ${first} under its key`)
        assert.notDeepEqual(decrypted(inits[(index + 1) % 3]!, segment, periodKey((index + 1) % 3).key), clear.get(first))
      }
    })
  })

  it("declares each Period's own pssh under its own @refId when referenced, its AdaptationSets naming it by @ref", async () => {
    await served(streamOf({ ...DRM_KEY_ROTATION, drmSignaling: "referenced" }), async (get) => {
      const periods = text(await get("manifest.mpd")).split("<Period").slice(1)
      assert.isAbove(periods.length, 1)
      const declared = periods.map((period) => {
        const [head, ...sets] = period.split("<AdaptationSet ")
        const refIds = [...head!.matchAll(/refId="([^"]+)">\s*<cenc:pssh>([^<]+)</g)].map(([, refId, pssh]) => [refId!, pssh!] as const)
        assert.lengthOf(refIds, 1)
        for (const set of sets) {
          assert.include(set, ` ref="${refIds[0]![0]}"/>`)
          assert.notInclude(set, "<cenc:pssh>")
        }
        return refIds[0]!
      })
      assert.strictEqual(new Set(declared.map(([refId]) => refId)).size, periods.length, "every @refId unique in the MPD")
      assert.strictEqual(new Set(declared.map(([, pssh]) => pssh)).size, periods.length, "every Period its own pssh")
    })
  })

  it("keeps one Period under the first key without the trigger, the key rotating in band", async () => {
    await served(streamOf(), async (get) => {
      const periods = periodsIn(text(await get("manifest.mpd")))
      assert.lengthOf(periods, 1)
      assert.deepStrictEqual(periods[0]!.kids, [uuidOf(periodKey(0).kid)])
    })
  })

  it("opens a live MPD's Period at each key change and keeps its @id and @start across refreshes", async () => {
    const refreshes: Array<ReturnType<typeof periodsIn>> = []
    for (const slid of [0, 2]) {
      const stream = streamOf({ ...DRM_KEY_ROTATION, source: { live: liveSource(slid), manifests: { ...LIVE_MANIFESTS, lowLatency: false } } })
      const origin = serve({ ...SERVE_DEFAULTS, clock: { ...SYSTEM_CLOCK, now: () => NOW }, fetch: () => Promise.reject(new Error("no source bytes are read")), streamOf: streamsOf({ ch: stream }) })
      try {
        refreshes.push(periodsIn(await (await origin.fetch(new Request("http://origin.test/ch/manifest.mpd"))).text()))
      } finally {
        await origin.close()
      }
    }
    const [before, after] = refreshes
    assert.deepStrictEqual(before!.map(({ kids, start }) => [start, kids]), [2, 3, 4].map((index) => [index * ROTATION, [uuidOf(periodKey(index).kid)]]))
    assert.deepStrictEqual(after!.map(({ kids, start }) => [start, kids]), [3, 4, 5].map((index) => [index * ROTATION, [uuidOf(periodKey(index).kid)]]))
    const kept = (periods: ReturnType<typeof periodsIn>) => periods.filter(({ start }) => start >= 3 * ROTATION && start <= 4 * ROTATION).map(({ id, start }) => [id, start])
    assert.deepStrictEqual(kept(after!), kept(before!), "a Period both refreshes list keeps its @id and @start")
  })
})
