import { bytesOfHex, concat, hexOf } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { memoryStore } from "beeframe/store/Store"
import { iterateIsobmffBoxes, rebaseSegmentDecodeTime } from "mediabunny"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { encryptInit } from "beeframe/packager/drm/Encrypt"
import { forTracks } from "beeframe/packager/drm/Keys"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { partsIn } from "../harness.ts"
import { ingestFixture, VIDEO_TIMESCALE } from "../publisher.ts"
import { served, testReceiverOf } from "./Served.ts"

const INIT = ingestFixture("v0-init.cmfv")
/** A four-second segment a publisher writes in two two-second chunks. */
const A = ingestFixture("v0-1.cmfv")
const B = ingestFixture("v0-2.cmfv")
const chunksOf = (k: number) => [rebaseSegmentDecodeTime(A, k * 4 * VIDEO_TIMESCALE), rebaseSegmentDecodeTime(B, k * 4 * VIDEO_TIMESCALE)] as const

/** Two four-second segments per crypto period: segments 0 and 1 under period 0, 2 and 3 under period 1. */
const ROTATION = 8

const periodKey = (index: number) => ({
  kid: bytesOfHex(`${(0x10 + index).toString(16)}1112131415161718191a1b1c1d1e1f`)!,
  key: bytesOfHex(`${(0x20 + index).toString(16)}2122232425262728292a2b2c2d2e2f`)!
})

const underPeriod = (index: number, tracks: ReadonlyArray<number>) => forTracks(staticProtection({ scheme: "cbcs", ...periodKey(index), systems: ["widevine"] }), tracks)

const liveOrigin = () => {
  const receiver = testReceiverOf({ ...INGEST_DEFAULTS, windowSeconds: 40, store: memoryStore() })
  const origin = serve({
    ...SERVE_DEFAULTS,
    fetch,
    clock: receiver.clock,
    streamOf: ({ name }) => ({
      source: { live: receiver.ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } },
      protection: (tracks, period) => underPeriod(period?.index ?? 0, tracks),
      keyRotationSeconds: ROTATION
    })
  })
  return { receiver, origin, [Symbol.asyncDispose]: origin.close }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const mdatOf = (bytes: Uint8Array) => {
  for (const box of iterateIsobmffBoxes(bytes)) if (box.type === "mdat") return bytes.subarray(box.start + box.headerSize, box.start + box.size)
  return new Uint8Array()
}

/** mp4decrypt keys a track by its `tenc` and never reads `seig`, so the init it is given states the key under test. */
const decrypted = (part: Uint8Array, period: number, key: Uint8Array) => {
  const scratch = mkdtempSync(join(tmpdir(), "rotated-parts-"))
  try {
    writeFileSync(join(scratch, "in.mp4"), concat(encryptInit(INIT, underPeriod(period, [1])), part))
    execFileSync("mp4decrypt", ["--key", `1:${hexOf(key)}`, join(scratch, "in.mp4"), join(scratch, "out.mp4")], { stdio: "ignore" })
    return mdatOf(new Uint8Array(readFileSync(join(scratch, "out.mp4"))))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** The kid each segment's EXT-X-KEY names, read out of its Widevine pssh, and the segment's own parts. */
const listedOf = (playlist: string) => {
  const listed: Array<{ readonly n: number; readonly kid: string }> = []
  let kid = ""
  for (const line of playlist.split("\n")) {
    const pssh = /^#EXT-X-KEY:.*base64,([^"]+)/.exec(line)
    if (pssh !== null) kid = Buffer.from(pssh[1]!, "base64").toString("hex").slice(-32)
    const segment = /^(\d+)\.m4s$/.exec(line)
    if (segment !== null) listed.push({ n: Number(segment[1]), kid })
  }
  return listed
}

describe("low-latency parts under key rotation", () => {
  it("lists no part of a segment being written under the next key below the previous key's EXT-X-KEY, and hints none", async () => {
    await using live = liveOrigin()
    await live.receiver.put("ch1/v0/init.cmfv", INIT, null)
    for (const k of [0, 1]) await live.receiver.put(`ch1/v0/${k}.cmfv`, concat(...chunksOf(k)), null)
    await live.receiver.put("ch1/v0/2.cmfv", concat(...chunksOf(2)), null)
    await live.receiver.put("ch1/v0/3.cmfv", chunksOf(3)[0], null)
    const before = text((await served(live.origin, "ch1", "v0/index.m3u8")).body)
    assert.deepStrictEqual(listedOf(before).map(({ kid, n }) => [n, kid]), [[0, hexOf(periodKey(0).kid)], [1, hexOf(periodKey(0).kid)], [2, hexOf(periodKey(1).kid)]])
    assert.isAbove(partsIn(before).filter(({ uri }) => uri === "2.m4s").length, 0, "the newest listed segment, under the new key, keeps its parts")

    await using edge = liveOrigin()
    await edge.receiver.put("ch1/v0/init.cmfv", INIT, null)
    for (const k of [0, 1, 2, 3, 4, 5, 6, 7]) await edge.receiver.put(`ch1/v0/${k}.cmfv`, concat(...chunksOf(k)), null)
    await edge.receiver.put("ch1/v0/8.cmfv", chunksOf(8)[0], null)
    await edge.receiver.put("ch1/v0/8.cmfv", concat(...chunksOf(8)), null)
    const playlist = text((await served(edge.origin, "ch1", "v0/index.m3u8")).body)
    const listed = listedOf(playlist)
    const last = listed.at(-1)!
    assert.strictEqual(last.n, 7, "segment 8 is the one being written")
    assert.strictEqual(last.kid, hexOf(periodKey(3).kid))
    assert.deepStrictEqual(partsIn(playlist).filter(({ uri }) => uri === "8.m4s"), [], "segment 8 opens period 4, so its parts would play under period 3's key")
    assert.notInclude(playlist, `#EXT-X-PRELOAD-HINT:TYPE=PART,URI="8.m4s"`)
  })

  it("serves each listed part under its own period's key, and no other", async () => {
    await using live = liveOrigin()
    await live.receiver.put("ch1/v0/init.cmfv", INIT, null)
    for (const k of [0, 1, 2]) await live.receiver.put(`ch1/v0/${k}.cmfv`, concat(...chunksOf(k)), null)
    await live.receiver.put("ch1/v0/3.cmfv", chunksOf(3)[0], null)
    const playlist = text((await served(live.origin, "ch1", "v0/index.m3u8")).body)
    const periodOf = new Map(listedOf(playlist).map(({ kid, n }) => [n, [0, 1].find((index) => hexOf(periodKey(index).kid) === kid)!]))
    const parts = partsIn(playlist)
    assert.deepStrictEqual([...new Set(parts.map(({ uri }) => uri))], ["1.m4s", "2.m4s"], "parts of two periods, the oldest segment's retired")
    for (const part of parts) {
      const n = Number(part.uri.split(".")[0])
      const period = periodOf.get(n)!
      const bytes = (await served(live.origin, "ch1", `v0/${part.uri}`, { range: `bytes=${part.offset}-${part.offset + part.size - 1}` })).body
      const clear = mdatOf(chunksOf(n)[parts.filter(({ uri }) => uri === part.uri).indexOf(part)]!)
      assert.deepStrictEqual(decrypted(bytes, period, periodKey(period).key), clear, `${part.uri} ${part.offset} under period ${period}'s key`)
      assert.notDeepEqual(decrypted(bytes, 1 - period, periodKey(1 - period).key), clear, `${part.uri} ${part.offset} under the other key`)
    }
  })
})
