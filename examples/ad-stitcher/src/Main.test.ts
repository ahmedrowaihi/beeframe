import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { assert, describe, it } from "vitest"
import { AD, spliced, UPSTREAM } from "./Main.ts"

const run = promisify(execFile)

const uris = (playlist: string) => playlist.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"))

describe("splicing an ad into a playlist someone else serves", () => {
  it("replaces the four seconds the cue marked with the ad's own segments, behind a discontinuity", () => {
    const playlist = spliced(UPSTREAM, AD)
    assert.deepStrictEqual(uris(playlist), [
      "1.m4s",
      "2.m4s",
      "https://ads.example/a/1.m4s",
      "https://ads.example/a/2.m4s",
      "5.m4s"
    ])
    assert.strictEqual(playlist.match(/#EXT-X-DISCONTINUITY/g)?.length, 2)
    assert.include(playlist, `#EXT-X-MAP:URI="https://ads.example/a/init.m4s"`)
  })

  it("prints that playlist when the example is run", async () => {
    const { stdout } = await run(process.execPath, [fileURLToPath(new URL("Main.ts", import.meta.url))])
    assert.strictEqual(stdout, [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      "#EXT-X-TARGETDURATION:2",
      `#EXT-X-MAP:URI="init.m4s"`,
      "#EXTINF:2,",
      "1.m4s",
      "#EXTINF:2,",
      "2.m4s",
      "#EXT-X-CUE-OUT:4",
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-MAP:URI="https://ads.example/a/init.m4s"`,
      "#EXTINF:2,",
      "https://ads.example/a/1.m4s",
      "#EXTINF:2,",
      "https://ads.example/a/2.m4s",
      "#EXT-X-CUE-IN",
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-MAP:URI="init.m4s"`,
      "#EXTINF:2,",
      "5.m4s",
      "#EXT-X-ENDLIST",
      "",
      ""
    ].join("\n"))
  })
})
