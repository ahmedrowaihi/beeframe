import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, assert, describe, it } from "vitest"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, responseOf, within } from "./fixtures/Served.ts"
import { streamsOf } from "./Stream.ts"

const directory = mkdtempSync(join(tmpdir(), "interlaced-"))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const encoded = (name: string, flags: ReadonlyArray<string>) => {
  const file = join(directory, name)
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-frames:v", "50", "-c:v", "libx264", ...flags, "-g", "25", file])
  return file
}

const representationOf = (file: string) =>
  within(serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ s: { source: { files: [pathToFileURL(file).href] } } }) }), async (origin) => {
    const mpd = await responseOf(origin, "s", "manifest.mpd")
    return /<Representation [^>]*>/.exec(new TextDecoder().decode(mpd.body))![0]
  })

describe("a video rendition's scan", () => {
  it("is stated interlaced on its DASH Representation where its SPS codes fields", async () => {
    const file = encoded("interlaced.mp4", ["-flags", "+ilme+ildct", "-x264-params", "tff=1"])
    assert.include(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-read_intervals", "%+#2", "-show_entries", "frame=interlaced_frame", "-of", "csv=p=0", file]).toString(), "1")
    assert.include(await representationOf(file), 'scanType="interlaced"')
  })

  it("is left unstated where its SPS codes frames only", async () => {
    assert.notInclude(await representationOf(encoded("progressive.mp4", [])), "scanType")
  })
})
