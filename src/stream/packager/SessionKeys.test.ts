import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { type Protection, staticProtection } from "beeframe/packager/drm/Domain"
import { forTracks, type KeyRule } from "beeframe/packager/drm/Keys"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture } from "./fixtures/Served.ts"
import { type Stream, streamsOf } from "./Stream.ts"

const FILES = [fixture("cmaf-video-sidx.mp4"), fixture("cmaf-audio-sidx.mp4")]
const kidOf = (first: number) => bytesOfHex(`${first.toString(16)}1112131415161718191a1b1c1d1e1f`)!
const KEY = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const keyUri = (kid: Uint8Array) => `https://keys.example/${hexOf(kid)}`

const protectionOf = (kid: Uint8Array, systems: Parameters<typeof staticProtection>[0]["systems"]) => staticProtection({ scheme: "cbcs", kid, key: KEY, systems })

const linesOf = async (stream: Stream, paths: ReadonlyArray<string>) => {
  const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ t: stream }) })
  try {
    return await Promise.all(paths.map(async (path) => {
      const response = await origin.fetch(new Request(`http://origin.test/t/${path}`))
      assert.strictEqual(response.status, 200, path)
      return (await response.text()).split("\n")
    }))
  } finally {
    await origin.close()
  }
}

/** An attribute list compared as RFC 8216bis 4.2 defines it, unordered: the writer orders a session key's differently. */
const attributesOf = (list: string) => list.split(/,(?=[A-Z0-9-]+=)/).sort().join(",")
const sessionKeysIn = (master: ReadonlyArray<string>) => master.filter((line) => line.startsWith("#EXT-X-SESSION-KEY:")).map((line) => attributesOf(line.slice("#EXT-X-SESSION-KEY:".length)))
const firstKeysIn = (media: ReadonlyArray<string>) => {
  const keys = media.findIndex((line) => line.startsWith("#EXT-X-KEY:"))
  const opened = media.slice(keys).findIndex((line) => !line.startsWith("#EXT-X-KEY:"))
  return media.slice(keys, keys + opened).map((line) => attributesOf(line.slice("#EXT-X-KEY:".length)))
}
const keyFormatOf = (attributes: string) => /KEYFORMAT="([^"]+)"/.exec(attributes)?.[1] ?? "identity"

describe("EXT-X-SESSION-KEY", () => {
  it("states each EXT-X-KEY a CMAF media playlist opens under, one per KEYFORMAT, none with METHOD=NONE", async () => {
    const protection: Protection = { ...protectionOf(kidOf(0x10), ["widevine", "playready", "fairplay"]), fairplayKeyUri: "skd://movie" }
    const [master, video, audio] = await linesOf({ source: { files: FILES }, protection: () => protection }, ["master.m3u8", "v0/index.m3u8", "a0/index.m3u8"])
    const session = sessionKeysIn(master!)
    assert.sameMembers(session, firstKeysIn(video!))
    assert.sameMembers(session, firstKeysIn(audio!))
    assert.sameMembers(session.map(keyFormatOf), ["urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed", "com.microsoft.playready", "com.apple.streamingkeydelivery"])
    assert.isTrue(session.every((key) => !key.includes("METHOD=NONE")))
    assert.include(master!.join("\n"), `URI="skd://movie"`)
    assert.isTrue(master!.findIndex((line) => line.startsWith("#EXT-X-SESSION-KEY")) < master!.findIndex((line) => line.startsWith("#EXT-X-STREAM-INF")))
  })

  it("states none under aws.drmsettings=exclude_session_keys, the master otherwise unchanged and its ETag its own, and the media playlists still keyed", async () => {
    const protection = protectionOf(kidOf(0x10), ["widevine", "playready"])
    const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ t: { source: { files: FILES }, protection: () => protection } }) })
    try {
      const get = (path: string) => origin.fetch(new Request(`http://origin.test/t/${path}`))
      const [full, excluded, media, mpd] = await Promise.all(["master.m3u8", "master.m3u8?aws.drmsettings=exclude_session_keys", "v0/index.m3u8?aws.drmsettings=exclude_session_keys", "manifest.mpd?aws.drmsettings=exclude_session_keys"].map(get))
      const [fullText, excludedText] = [await full!.text(), await excluded!.text()]
      assert.lengthOf(sessionKeysIn(fullText.split("\n")), 2)
      assert.deepStrictEqual(sessionKeysIn(excludedText.split("\n")), [])
      const versionless = (lines: ReadonlyArray<string>) => lines.filter((line) => !line.startsWith("#EXT-X-VERSION:"))
      assert.deepStrictEqual(versionless(excludedText.split("\n")), versionless(fullText.split("\n").filter((line) => !line.startsWith("#EXT-X-SESSION-KEY:"))))
      assert.include(excludedText, "#EXT-X-VERSION:1", "KEYFORMAT no longer needs version 5")
      assert.notStrictEqual(excluded!.headers.get("etag"), full!.headers.get("etag"))
      assert.include(await media!.text(), "#EXT-X-KEY:")
      assert.strictEqual(mpd!.status, 200)
      assert.strictEqual((await get("master.m3u8?aws.drmsettings=nope")).status, 400)
    } finally {
      await origin.close()
    }
  })

  it("states none for a clear stream", async () => {
    const [master] = await linesOf({ source: { files: FILES } }, ["master.m3u8"])
    assert.deepStrictEqual(sessionKeysIn(master!), [])
  })

  it("states the video's and the audio's under separate keys", async () => {
    const protection: Protection = { ...protectionOf(kidOf(0x10), ["widevine"]), audio: protectionOf(kidOf(0xa0), ["widevine"]) }
    const [master, video, audio] = await linesOf({ source: { files: FILES }, protection: () => protection }, ["master.m3u8", "v0/index.m3u8", "a0/index.m3u8"])
    assert.sameMembers(sessionKeysIn(master!), [...firstKeysIn(video!), ...firstKeysIn(audio!)])
    assert.lengthOf(sessionKeysIn(master!), 2)
  })

  it("states a rotating stream's first crypto period's keys, not every period's", async () => {
    const rule: KeyRule = (_, tracks, period) => forTracks(protectionOf(kidOf(0x10 + (period?.index ?? 0)), ["widevine"]), tracks)
    const stream: Stream = { source: { files: FILES }, protection: (tracks, period) => rule("t", tracks, period), keyRotationSeconds: 4 }
    const [master, video] = await linesOf(stream, ["master.m3u8", "v0/index.m3u8"])
    assert.isAbove(video!.filter((line) => line.startsWith("#EXT-X-KEY:")).length, 1, "the media playlist rotates")
    assert.deepStrictEqual(sessionKeysIn(master!), firstKeysIn(video!))
  })

  it("states MPEG-TS's AES-128 key as each media playlist's first EXT-X-KEY", async () => {
    const protection = protectionOf(kidOf(0x10), ["clearkey"])
    const [master, video] = await linesOf({ source: { files: FILES }, protection: () => protection, keyUri, segments: "ts" }, ["master.m3u8", "v0/index.m3u8"])
    assert.deepStrictEqual(sessionKeysIn(master!), firstKeysIn(video!))
    assert.deepStrictEqual(sessionKeysIn(master!), [attributesOf(`METHOD=AES-128,URI="${keyUri(kidOf(0x10))}"`)])
  })
})
