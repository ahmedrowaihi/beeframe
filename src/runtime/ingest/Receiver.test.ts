import { concat } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { memoryStore, type Store, StoreFailed } from "beeframe/store/Store"
import { emsgOf } from "beeframe/scte35/Emsg"
import { iterateIsobmffBoxes, rebaseSegmentDecodeTime } from "mediabunny"
import { INGEST_DEFAULTS, servedAsPushed } from "./Ingest.ts"
import { WHOLE_WINDOW } from "./Live.ts"
import { type Receiver, receiverOf } from "./Receiver.ts"
import { trackIn } from "./Window.ts"

const bytesOf = (file: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", file)))

const TICKS = 12_800
const INIT = bytesOf("v0-init.cmfv")
const A = bytesOf("v0-1.cmfv")

const urlOf = (path: string) => `http://receiver.test/${path}`

const requestOf = (path: string, body: Uint8Array) =>
  new Request(urlOf(path), { method: "PUT", body, headers: { "content-length": String(body.length) } })

const utf8 = (text: string) => new TextEncoder().encode(text)

/** Sent in pieces that fall nowhere near an object boundary, as a socket would deliver them. */
const streamed = (path: string, track: Uint8Array) =>
  new Request(urlOf(path), {
    method: "POST",
    duplex: "half",
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < track.length; at += 997) controller.enqueue(track.subarray(at, at + 997))
        controller.close()
      }
    })
  })

const receiving = () => receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })

const passingThrough = () => receiverOf({ ...INGEST_DEFAULTS, publisherOf: servedAsPushed, store: memoryStore() })

const pushTo = (ingest: Receiver) => (path: string, body: Uint8Array) => ingest.fetch(requestOf(path, body))

const refusalOf = async (response: Response) => ({ status: response.status, tag: JSON.parse(await response.text())._tag })

describe("receiverOf", () => {
  /** MediaLive's CMAF ingest output group pushes each object under `Streams(<track>)/`. */
  it("takes MediaLive's pushes under Streams(<track>), and the window has what it published", async () => {
    const { fetch, liveSourceOf } = receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })
    for (const [path, bytes] of [["InitializationSegment", INIT], ["Segment(1789983527)", concat(A, bytesOf("v0-2.cmfv"))], ["Segment(1789983531)", rebaseSegmentDecodeTime(A, 4 * TICKS)]] as const) {
      const pushed = await fetch(requestOf(`chx/Streams(v0.cmfv)/${path}`, bytes))
      assert.strictEqual(pushed.status, 204, path)
    }
    const live = (await liveSourceOf("chx").window()).listed(WHOLE_WINDOW)
    assert.deepStrictEqual(live?.index.renditions.map(({ id }) => id), ["v0"], "the track MediaLive named inside Streams(…) is offered")
    assert.isAbove(live!.index.renditions[0]!.segments.length, 0)
  })
})

describe("receive", () => {
  const ts = (n: number) => new Uint8Array(376).map((_, i) => (i % 188 === 0 ? 0x47 : (n * 7 + i) % 251))

  const mediaPlaylist = (from: number, count: number) =>
    [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:2",
      `#EXT-X-MEDIA-SEQUENCE:${from}`,
      ...Array.from({ length: count }, (_, k) => [`#EXTINF:1.00000,`, `index_720p_${String(from + k).padStart(5, "0")}.ts`]).flat(),
      ""
    ].join("\n")

  const objectIn = (ingest: Receiver, channel: string, path: string) => ingest.liveSourceOf(channel).objectOf(path)

  /** Interface-2 as an encoder pushes it, taken from a recorded MediaLive session: the publisher owns these manifests. */
  it("holds segments pushed before any playlist, and reads each back exactly as it was pushed", async () => {
    const ingest = passingThrough()
    const push = pushTo(ingest)
    for (const n of [1, 2, 3]) {
      assert.strictEqual((await push(`hp/index_720p_${String(n).padStart(5, "0")}.ts`, ts(n))).status, 204, `segment ${n}`)
    }
    assert.strictEqual((await push("hp/index_720p.m3u8", utf8(mediaPlaylist(1, 3)))).status, 204)

    const second = await objectIn(ingest, "hp", "index_720p_00002.ts")
    assert.deepStrictEqual({ bytes: second?.bytes, contentType: second?.contentType }, { bytes: ts(2), contentType: "video/mp2t" })
    assert.isString(second?.revision)
    const playlist = await objectIn(ingest, "hp", "index_720p.m3u8")
    assert.strictEqual(playlist?.contentType, "application/vnd.apple.mpegurl")
    assert.strictEqual(new TextDecoder().decode(playlist?.bytes), mediaPlaylist(1, 3), "the playlist is held as written, not rebuilt")
    assert.isTrue((await ingest.liveSourceOf("hp").window()).passedThrough)
  })

  it("serves a publisher's own playlists on the channel its rule maps it to, not under the name it pushed", async () => {
    const ingest = receiverOf({ ...INGEST_DEFAULTS, publisherOf: (pushed) => ({ ...servedAsPushed(pushed), channel: pushed.replace(/^live-/, "") }), store: memoryStore() })
    const push = pushTo(ingest)
    await push("live-hm/index_720p_00001.ts", ts(1))
    await push("live-hm/index_720p.m3u8", utf8(mediaPlaylist(1, 1)))
    assert.deepStrictEqual((await objectIn(ingest, "hm", "index_720p_00001.ts"))?.bytes, ts(1))
    assert.strictEqual(new TextDecoder().decode((await objectIn(ingest, "hm", "index_720p.m3u8"))?.bytes), mediaPlaylist(1, 1))
    assert.isTrue((await ingest.liveSourceOf("hm").window()).passedThrough)
    await ingest.fetch(new Request(urlOf("live-hm/index_720p.m3u8"), { method: "DELETE" }))
    assert.isUndefined(await objectIn(ingest, "hm", "index_720p.m3u8"), "the publisher's expiry removes what it pushed")
  })

  it("replaces a playlist pushed again under the same name, since that is how it is refreshed", async () => {
    const ingest = passingThrough()
    const push = pushTo(ingest)
    await push("hq/index_720p.m3u8", utf8(mediaPlaylist(1, 3)))
    await push("hq/index_720p.m3u8", utf8(mediaPlaylist(2, 3)))
    const playlist = await objectIn(ingest, "hq", "index_720p.m3u8")
    assert.strictEqual(new TextDecoder().decode(playlist?.bytes), mediaPlaylist(2, 3), "the newer push is what is held")
  })

  it("gives an object a new revision each time its name is pushed, though the bytes are as long", async () => {
    const ingest = passingThrough()
    const push = pushTo(ingest)
    await push("hs/index_720p_00001.ts", ts(1))
    const first = await objectIn(ingest, "hs", "index_720p_00001.ts")
    await push("hs/index_720p_00001.ts", ts(2))
    const again = await objectIn(ingest, "hs", "index_720p_00001.ts")
    assert.strictEqual(again?.bytes.length, first?.bytes.length)
    assert.notStrictEqual(again?.revision, first?.revision)
  })

  it("gives an object pushed again after its publisher deleted it a revision it never had", async () => {
    const ingest = passingThrough()
    const push = pushTo(ingest)
    await push("hd/index_720p_00001.ts", ts(1))
    const first = await objectIn(ingest, "hd", "index_720p_00001.ts")
    assert.strictEqual((await ingest.fetch(new Request(urlOf("hd/index_720p_00001.ts"), { method: "DELETE" }))).status, 204)
    await push("hd/index_720p_00001.ts", ts(2))
    const again = await objectIn(ingest, "hd", "index_720p_00001.ts")
    assert.strictEqual(again?.bytes.length, first?.bytes.length)
    assert.notStrictEqual(again?.revision, first?.revision, "or a player holding the first is told its copy is current")
  })

  it("treats an object whose store states no version as absent rather than inventing a revision", async () => {
    const store = memoryStore()
    const ingest = receiverOf({ ...INGEST_DEFAULTS, store: { ...store, read: async (key) => ({ bytes: (await store.read(key)).bytes, version: null }) } })
    const push = pushTo(ingest)
    await push("ht/index_720p_00001.ts", ts(1))
    assert.isUndefined(await objectIn(ingest, "ht", "index_720p_00001.ts"))
  })

  it("lets go of a segment the publisher deletes as its window moves on", async () => {
    const ingest = passingThrough()
    const push = pushTo(ingest)
    await push("hr/index_720p_00001.ts", ts(1))
    assert.isDefined(await objectIn(ingest, "hr", "index_720p_00001.ts"))

    assert.strictEqual((await ingest.fetch(new Request(urlOf("hr/index_720p_00001.ts"), { method: "DELETE" }))).status, 204)
    assert.isUndefined(await objectIn(ingest, "hr", "index_720p_00001.ts"), "what was deleted is gone")
  })

  /** A whole track down one request, which several encoders prefer below about a second of fragment. */
  it("publishes a whole track sent down one open request with no length, segment by segment as each completes", async () => {
    const ingest = receiving()
    const track = concat(INIT, A, rebaseSegmentDecodeTime(A, 2 * TICKS), rebaseSegmentDecodeTime(A, 4 * TICKS))
    assert.strictEqual((await ingest.fetch(streamed("lr/Streams(v0.cmfv)", track))).status, 204, "the stream was taken")

    const video = trackIn(await ingest.windowOf("lr"), "v0")
    assert.strictEqual(video?.segments.length, 3, "every segment in the stream was published, not just the last")
    assert.deepStrictEqual(await ingest.bytesOf(video!.segments[0]!.key), A, "and each is the publisher's own bytes")
  })

  it("takes one object sent chunked, with no length, as that object rather than as a track", async () => {
    const ingest = receiving()
    assert.strictEqual((await ingest.fetch(streamed("ck/v0/init.cmfv", INIT))).status, 204)
    assert.strictEqual((await ingest.fetch(streamed("ck/v0/1.cmfv", A))).status, 204)
    assert.deepStrictEqual(trackIn(await ingest.windowOf("ck"), "v0")?.segments.map(({ key }) => key), ["ck/v0/1.cmfv"])
  })

  /**
   * Grouped by the path alone, two tracks down one request overwrite each other. The fixtures are one
   * track copied with its `tkhd` and `tfhd` ids rewritten, since every fixture here declares track 1, and
   * interleaved, as a publisher multiplexing onto one connection would send them.
   */
  it("keeps two tracks sent down one request apart, by the track id each declares", async () => {
    const ingest = receiving()
    const asTrack = (input: Uint8Array, id: number) => {
      const out = input.slice()
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
      const walk = (start: number, end: number) => {
        for (const box of iterateIsobmffBoxes(out, start, end)) {
          const content = box.start + box.headerSize
          if (box.type === "tfhd") view.setUint32(content + 4, id)
          else if (box.type === "tkhd") view.setUint32(content + (out[content] === 1 ? 20 : 12), id)
          else if (["moov", "trak", "moof", "traf"].includes(box.type)) walk(content, box.start + box.size)
        }
      }
      walk(0, out.length)
      return out
    }

    const track = concat(INIT, asTrack(INIT, 2), A, asTrack(A, 2), rebaseSegmentDecodeTime(A, 2 * TICKS))
    assert.strictEqual((await ingest.fetch(streamed("mx/Streams(both.cmfv)", track))).status, 204)

    const window = await ingest.windowOf("mx")
    assert.isDefined(trackIn(window, "both"), "the first track keeps the name the path gave it")
    assert.isDefined(trackIn(window, "both-2"), "the second is held apart by the track id it declares")
  })

  /** DASH-IF Live Media Ingest: `412` sends the init again, and any other `4xx` is not retried as it was. */
  it("refuses a push with the status the ingest protocol gives its failure", async () => {
    const ingest = receiving()
    const push = pushTo(ingest)
    assert.deepStrictEqual(await refusalOf(await push("ch1/v0/1.cmfv", A)), { status: 412, tag: "SegmentBeforeInit" })
    assert.deepStrictEqual(await refusalOf(await push("ch1/v0/1.bin", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))), {
      status: 415,
      tag: "UnsupportedMedia"
    })
    await push("ch1/v0/init.cmfv", INIT)
    assert.deepStrictEqual(await refusalOf(await push("ch1/v0/1.cmfv", A.slice(0, 300))), { status: 400, tag: "MalformedPush" })
  })

  it("responds 404 to a URL that names no object, and 405 to a method that is not a push", async () => {
    const ingest = receiving()
    assert.strictEqual((await ingest.fetch(new Request(urlOf(""), { method: "PUT", body: INIT }))).status, 404)
    const read = await ingest.fetch(new Request(urlOf("ch1/v0/init.cmfv")))
    assert.strictEqual(read.status, 405)
    assert.strictEqual(read.headers.get("allow"), "PUT, POST, DELETE")
  })
})

/** A store whose every call is `fail`, which is how a bucket that is down or a bug in the host's store looks to a push. */
const broken = (failure: StoreFailed): Store => {
  const fail = () => Promise.reject(failure)
  return { read: fail, write: fail, remove: fail, keys: fail }
}

const chunked = (...chunks: ReadonlyArray<Uint8Array>) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    }
  })

describe("a push that is hostile or broken", () => {
  it("refuses an object past objectBytes with 413, from a box's stated size or from a body", async () => {
    const { fetch } = receiverOf({ ...INGEST_DEFAULTS, objectBytes: 1000, store: memoryStore() })
    const header = new Uint8Array(8)
    new DataView(header.buffer).setUint32(0, 1001)
    header.set(utf8("mdat"), 4)
    const track = await fetch(new Request(urlOf("ch/Streams(v0.cmfv)"), { method: "POST", duplex: "half", body: chunked(header) }))
    assert.strictEqual(track.status, 413, "a box that states more than the limit")
    const whole = await fetch(new Request(urlOf("ch/v0/1.cmfv"), { method: "PUT", duplex: "half", body: chunked(new Uint8Array(600), new Uint8Array(600)) }))
    assert.strictEqual(whole.status, 413, "a body that comes to more than the limit, with no Content-Length")
  })

  it("answers 400 to a box with a 64-bit size of zero, and does not hang", async () => {
    const ingest = receiving()
    const box = new Uint8Array(32)
    box.set([0, 0, 0, 1, ...utf8("mdat")], 0)
    const response = await ingest.fetch(new Request(urlOf("ch/Streams(v0.cmfv)"), { method: "POST", duplex: "half", body: chunked(box) }))
    assert.strictEqual(response.status, 400)
  })

  it("answers 400 to a body that errors part-way", async () => {
    const ingest = receiving()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(INIT.subarray(0, 100))
        controller.error(new Error("client aborted"))
      }
    })
    const response = await ingest.fetch(new Request(urlOf("ch/Streams(v0.cmfv)"), { method: "POST", duplex: "half", body }))
    assert.strictEqual(response.status, 400)
  })

  it("answers 400 to an init whose timescale is zero", async () => {
    const ingest = receiving()
    const push = pushTo(ingest)
    const init = INIT.slice()
    const at = Buffer.from(init).indexOf("mdhd")
    new DataView(init.buffer).setUint32(at + 16, 0)
    assert.strictEqual((await push("ch/v0/init.cmfv", init)).status, 400)
  })

  it("refuses an init it cannot read for encryption rather than serving it as clear", async () => {
    const ingest = receiving()
    const push = pushTo(ingest)
    const init = INIT.slice()
    new DataView(init.buffer).setUint32(Buffer.from(init).indexOf("avc1") - 4, 0x7fffffff)
    assert.deepStrictEqual(await refusalOf(await push("ce/v0/init.cmfv", init)), { status: 400, tag: "MalformedPush" })
    assert.isUndefined(trackIn(await ingest.windowOf("ce"), "v0"))
  })

  it("refuses an init one of whose tracks cannot be read, though the other can", async () => {
    const ingest = receiving()
    const push = pushTo(ingest)
    const dir = mkdtempSync(join(tmpdir(), "two-tracks-"))
    const fileOf = (name: string, ...parts: ReadonlyArray<Uint8Array>) => (writeFileSync(join(dir, name), concat(...parts)), join(dir, name))
    const muxed = join(dir, "muxed.mp4")
    execFileSync("ffmpeg", ["-v", "error", "-i", fileOf("v.mp4", INIT, A), "-i", fileOf("a.mp4", bytesOf("a0-init.cmfa"), bytesOf("a0-1.cmfa")), "-map", "0", "-map", "1", "-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof", muxed])
    const bytes = new Uint8Array(readFileSync(muxed))
    rmSync(dir, { recursive: true })
    const init = bytes.slice(0, Buffer.from(bytes).indexOf("moof") - 4)
    new DataView(init.buffer).setUint32(Buffer.from(init).indexOf("avc1") - 4, 0x7fffffff)
    assert.deepStrictEqual(await refusalOf(await push("cm/m0/init.cmfm", init)), { status: 400, tag: "MalformedPush" })
  })

  it("reads an emsg whose text is not UTF-8 and takes the push", async () => {
    const ingest = receiving()
    const push = pushTo(ingest)
    const box = emsgOf({ scheme: "abcd", id: 1, presentation: 1, duration: 1, message: new Uint8Array(4) }, 90_000)
    box.set([0xff, 0xbf, 0xbf, 0xbf], 32)
    await push("ch/v0/init.cmfv", INIT)
    assert.strictEqual((await push("ch/v0/1.cmfv", concat(box, A))).status, 204)
  })

  it("tells the publisher the window could not be written and not where the store is", async () => {
    const ingest = receiverOf({ ...INGEST_DEFAULTS, store: broken(new StoreFailed({ error: "GET http://bucket.internal.test/ingest/ch" })) })
    const response = await ingest.fetch(requestOf("ch/v0/init.cmfv", INIT))
    const text = await response.text()
    assert.strictEqual(response.status, 502)
    assert.notInclude(text, "bucket.internal.test")
  })

  it("resolves a defect as a 500 instead of rejecting the host's fetch", async () => {
    const { fetch } = receiverOf({ ...INGEST_DEFAULTS, publisherOf: () => { throw new Error("rule bug") }, store: memoryStore() })
    assert.strictEqual((await fetch(requestOf("ch/v0/init.cmfv", INIT))).status, 500)
  })
})
