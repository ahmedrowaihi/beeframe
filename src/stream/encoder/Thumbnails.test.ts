import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { streamsOf } from "beeframe/packager/Stream"
import { ALL_FORMATS, BufferTarget, Conversion, FilePathSource, Input, MpegTsOutputFormat, Output, ReadableStreamSource } from "mediabunny"
import { noInputErrors, noInputStatus, noOutputErrors, RELAY_DEFAULTS, relayOf } from "beeframe/relay/Relay"
import { ran, settled, testClock, until } from "beeframe/gen/Testing"
import { imageOf, rgbAt } from "./fixtures/Media.ts"
import { captureFrames, type ImageFormat, type SourceThumbnail, sourceThumbnailsOf, writeThumbnails } from "./Thumbnails.ts"

const LONG = join(process.env.REPOSITORY_ROOT!, "assets", "long.mp4")
const signal = AbortSignal.timeout(300_000)

/** The source frame shown at `seconds`, scaled to a tile, decoded by the fork straight from the file. */
const frameAt = async (seconds: number) => (await rgbAt(LONG, seconds, "scale=160:90")).data

/** The 160x90 tile at `left`, `top` of an RGB picture `width` wide. */
const tileOf = (rgb: Uint8Array, width: number, left: number, top: number) =>
  Uint8Array.from({ length: 160 * 90 * 3 }, (_, at) => rgb[((top + Math.floor(at / 480)) * width + left + Math.floor((at % 480) / 3)) * 3 + (at % 3)]!)

/** The mean absolute difference of two pictures' samples, 0 to 255. */
const difference = (a: Uint8Array, b: Uint8Array) => a.reduce((sum, value, at) => sum + Math.abs(value - b[at]!), 0) / a.length

const generated = async (format: ImageFormat) => {
  const sheets = new Map<number, Uint8Array>()
  const written = await writeThumbnails({
    source: new FilePathSource(LONG),
    tile: { width: 160, height: 90 },
    layout: { columns: 5, rows: 2 },
    secondsPerTile: 2.5,
    format,
    quality: 80,
    write: async (n, bytes) => void sheets.set(n, bytes),
    signal
  })
  return { sheets, written }
}

/** The host's fetch: the source by range from disk, and the sheets from where `write` kept them. */
const hostFetch = (sheets: ReadonlyMap<number, Uint8Array>) => {
  const file = readFileSync(LONG)
  return async (request: Request) => {
    const sheet = /^https:\/\/sheets\.example\/(\d+)$/.exec(request.url)
    if (sheet !== null) {
      const bytes = sheets.get(Number(sheet[1]))
      return bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes, { headers: { etag: `"${bytes.length}"` } })
    }
    const range = /bytes=(\d+)-(\d*)/.exec(request.headers.get("range") ?? "")
    if (range === null) return new Response(file, { headers: { etag: '"long"' } })
    const end = range[2] === "" ? file.length - 1 : Math.min(Number(range[2]), file.length - 1)
    return new Response(file.subarray(Number(range[1]), end + 1), { status: 206, headers: { etag: '"long"', "content-range": `bytes ${range[1]}-${end}/${file.length}` } })
  }
}

describe("writeThumbnails", { timeout: 300_000 }, () => {
  /**
   * long.mp4 runs 60.032 s, its audio 32 ms past its 60 s video, so at 2.5 s a tile it is 24 tiles over the
   * video: three 5x2 sheets with four on the last, the count the packager derives from where the same video
   * ends, and a last sheet that is not full.
   */
  it("writes the sheets the packager then serves, in HLS and DASH, with the tiles it announces", async () => {
    const { sheets, written } = await generated("jpeg")
    assert.strictEqual(written.sheets, 3)
    assert.deepStrictEqual([...sheets.keys()], [1, 2, 3])
    assert.strictEqual(written.contentType, "image/jpeg")
    const origin = serve({
      ...SERVE_DEFAULTS,
      fetch: hostFetch(sheets),
      streamOf: streamsOf({ movie: { source: { files: ["https://storage.example/long.mp4"] }, thumbnails: [{ ...written, id: "thumbs", sheet: (n) => `https://sheets.example/${n}` }] } })
    })
    const get = (path: string) => origin.fetch(new Request(`https://cdn.example/movie/${path}`))
    try {
      const master = await (await get("master.m3u8")).text()
      const image = master.split("\n").find((line) => line.startsWith("#EXT-X-IMAGE-STREAM-INF:")) ?? ""
      for (const attribute of [`BANDWIDTH=${written.bandwidth}`, "RESOLUTION=160x90", `URI="thumbs/index.m3u8"`]) assert.include(image, attribute)
      const playlist = await (await get("thumbs/index.m3u8")).text()
      assert.deepStrictEqual(playlist.split("\n").filter((line) => line.endsWith(".jpg")), ["1.jpg", "2.jpg", "3.jpg"])
      assert.strictEqual(playlist.split("#EXT-X-TILES:RESOLUTION=160x90,LAYOUT=5x2,DURATION=2.5").length - 1, 3)
      assert.deepStrictEqual(playlist.split("\n").filter((line) => line.startsWith("#EXTINF:")), ["#EXTINF:25.000,", "#EXTINF:25.000,", "#EXTINF:10.000,"], "the last sheet lists only the seconds it covers")
      const mpd = await (await get("manifest.mpd")).text()
      assert.match(mpd, /<AdaptationSet[^>]*contentType="image"[^>]*mimeType="image\/jpeg"/)
      assert.include(mpd, 'width="800" height="180"')
      assert.include(mpd, 'value="5x2"')
      assert.include(mpd, 'media="thumbs/$Number$.jpg"')
      assert.include(mpd, '<S t="0" d="25000" r="2"/>', "three sheets, the last whole as DASH-IF reads a tile, cut by the Period end")
      for (const n of [1, 2, 3]) {
        const response = await get(`thumbs/${n}.jpg`)
        assert.strictEqual(response.headers.get("content-type"), "image/jpeg")
        const bytes = new Uint8Array(await response.arrayBuffer())
        assert.deepStrictEqual(bytes, sheets.get(n), `sheet ${n} is served as written`)
        const { codec, height, width } = await imageOf(bytes)
        assert.deepStrictEqual([codec, width, height], ["mjpeg", 800, 180])
      }
      assert.strictEqual((await get("thumbs/4.jpg")).status, 404)
    } finally {
      await origin.close()
    }
    for (const n of [1, 2, 3]) {
      const rgb = (await imageOf(sheets.get(n)!)).data
      for (let cell = 0; cell < 10; cell++) {
        const tile = (n - 1) * 10 + cell
        const drawn = tileOf(rgb, 800, (cell % 5) * 160, Math.floor(cell / 5) * 90)
        if (tile >= 24) {
          assert.isBelow(difference(drawn, new Uint8Array(drawn.length)), 2, `cell ${cell} of the last sheet is past the end, so black`)
          continue
        }
        const own = difference(drawn, await frameAt(Math.min(tile * 2.5, 59.96)))
        assert.isBelow(own, 6, `tile ${tile} is the frame at ${tile * 2.5}s`)
        if (tile > 0) assert.isBelow(own, difference(drawn, await frameAt(tile * 2.5 - 0.5)), `tile ${tile} is not the frame half a second earlier`)
      }
    }
  })

  it("writes WebP sheets, served as image/webp", async () => {
    const { sheets, written } = await generated("webp")
    assert.strictEqual(written.contentType, "image/webp")
    const sheet = sheets.get(1)!
    assert.strictEqual(Buffer.from(sheet.subarray(0, 4)).toString("latin1"), "RIFF")
    assert.strictEqual(Buffer.from(sheet.subarray(8, 12)).toString("latin1"), "WEBP")
    const { codec, height, width } = await imageOf(sheet)
    assert.deepStrictEqual([codec, width, height], ["webp", 800, 180])
  })
})

describe("captureFrames", { timeout: 120_000 }, () => {
  it("captures the frame shown at each time, its aspect kept, in the order asked", async () => {
    const [late, poster] = await captureFrames({ source: new FilePathSource(LONG), times: [40, 0], height: 180, format: "jpeg", quality: 90, signal })
    const { codec, height, width } = await imageOf(poster!)
    assert.deepStrictEqual([codec, width, height], ["mjpeg", 320, 180])
    const at = async (image: Uint8Array) => (await imageOf(image, "scale=160:90")).data
    assert.isBelow(difference(await at(poster!), await frameAt(0)), 6)
    assert.isBelow(difference(await at(late!), await frameAt(40)), 6)
    assert.isAbove(difference(await at(late!), await frameAt(0)), 6, "the two captures are different frames")
  })
})

describe("sourceThumbnailsOf", { timeout: 120_000 }, () => {
  it("writes a standby relay input's frame every everySeconds through the tap, each reported as it is taken", async () => {
    const ts = new BufferTarget()
    using file = new Input({ source: new FilePathSource(LONG), formats: ALL_FORMATS })
    await (await Conversion.init({ input: file, output: new Output({ format: new MpegTsOutputFormat(), target: ts }), trim: { start: 0, end: 13 } })).execute()
    const bytes = new Uint8Array(ts.buffer!)
    const clock = testClock(0)
    const stopping = new AbortController()
    const feeds = new Map<string, ReadableStreamDefaultController<Uint8Array>>()
    const inputOf = (name: string) => ({ name, sourceOf: () => new ReadableStreamSource(new ReadableStream<Uint8Array>({ start: (controller) => void feeds.set(name, controller) })) })
    let tap!: ReadableStreamDefaultController<Uint8Array>
    const tapped = new ReadableStream<Uint8Array>({ start: (controller) => void (tap = controller) })
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      clock,
      inputs: [inputOf("primary"), inputOf("standby")],
      outputs: [],
      onInputError: noInputErrors,
      onInputStatus: noInputStatus,
      onInputPackets: (input, packets) => (input === "standby" ? tap.enqueue(packets) : undefined),
      onOutputError: noOutputErrors,
      signal: stopping.signal
    })
    const thumbnails: Array<SourceThumbnail & { readonly fed: number }> = []
    const written = new Map<number, BufferTarget>()
    let fed = 0
    const capturing = sourceThumbnailsOf({
      source: new ReadableStreamSource(tapped),
      everySeconds: 4,
      height: 180,
      quality: 90,
      targetOf: (n) => {
        const target = new BufferTarget()
        written.set(n, target)
        return target
      },
      onThumbnail: (thumbnail) => void thumbnails.push({ ...thumbnail, fed }),
      signal
    })
    await settled()
    const chunk = 188 * 512
    for (let at = 0; at < bytes.length; at += chunk) {
      for (const feed of feeds.values()) feed.enqueue(bytes.slice(at, at + chunk))
      fed = at + chunk
      if (at < bytes.length / 2 && fed >= bytes.length / 2) assert.isTrue(await until(() => thumbnails.length >= 2, { timeoutMs: 30_000, everyMs: 20 }), "the first thumbnails reported while the source still runs")
      await settled()
      await ran(clock.adjust(20))
    }
    tap.close()
    await capturing
    stopping.abort()
    await relay.ended
    assert.deepStrictEqual(thumbnails.map(({ n }) => n), [0, 1, 2, 3])
    assert.isBelow(thumbnails[1]!.fed, bytes.length)
    const first = thumbnails[0]!.timestamp
    for (const { bytes: image, n, timestamp } of thumbnails) {
      assert.isTrue(Buffer.from(new Uint8Array(written.get(n)!.buffer!)).equals(Buffer.from(image)), "the JPEG reported is the one written")
      const { codec, height, width } = await imageOf(image)
      assert.deepStrictEqual([codec, width, height], ["mjpeg", 320, 180])
      assert.closeTo(timestamp - first, n * 4, 0.1)
      assert.isBelow(difference((await imageOf(image, "scale=160:90")).data, await frameAt(timestamp - first)), 6, `thumbnail ${n} is the frame then`)
    }
  })

  it("resolves once aborted on a source that never ends", async () => {
    const stopping = new AbortController()
    const capturing = sourceThumbnailsOf({ source: new ReadableStreamSource(new ReadableStream()), everySeconds: 1, height: 90, quality: 50, targetOf: () => new BufferTarget(), onThumbnail: () => undefined, signal: stopping.signal })
    await settled()
    stopping.abort()
    await capturing
  })
})
