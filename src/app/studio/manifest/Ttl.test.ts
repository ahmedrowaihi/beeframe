import { describe, expect, it } from "vitest"
import { MASTER_TTL_MS, ttlMsOf } from "./Ttl.ts"

describe("ttlMsOf", () => {
  it("a live playlist is cached for half a target duration, an ended one forever", () => {
    expect(ttlMsOf("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.ts", MASTER_TTL_MS)).toBe(3000)
    expect(ttlMsOf("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.ts\n#EXT-X-ENDLIST", MASTER_TTL_MS)).toBe(Infinity)
  })

  it("a live playlist without a target duration has no TTL to read", () => {
    expect(ttlMsOf("#EXTM3U\n#EXTINF:6,\na.ts", MASTER_TTL_MS)).toBeNull()
  })

  it("how long a master is cached is the deployment's, since a rendition list changes on its own schedule", () => {
    const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.4d401f"\nhi.m3u8\n`
    expect(ttlMsOf(master, MASTER_TTL_MS)).toBe(MASTER_TTL_MS)
    expect(ttlMsOf(master, 5000)).toBe(5000)
    expect(ttlMsOf("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.ts", 5000), "a media playlist took the master's age").toBe(3000)
  })
})
