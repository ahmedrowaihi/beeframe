import { type ChildProcess, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from "mediabunny"

const source = join(process.env.REPOSITORY_ROOT!, "assets", "long.mp4")

interface Running {
  readonly child: ChildProcess
  readonly media: string
  readonly hls: string
  readonly dash: string
}

const started = (): Promise<Running> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("Main.ts", import.meta.url)), source], { stdio: ["ignore", "pipe", "inherit"] })
    const said: Array<string> = []
    child.once("exit", (code) => reject(new Error(`the example exited with ${code} before serving:\n${said.join("\n")}`)))
    createInterface({ input: child.stdout! }).on("line", (line) => {
      said.push(line)
      const dash = /^DASH (\S+)/.exec(line)?.[1]
      if (dash === undefined) return
      const text = said.join("\n")
      resolve({ child, media: /into (\S+)$/m.exec(text)![1]!, hls: /^HLS {2}(\S+)/m.exec(text)![1]!, dash })
    })
  })

const digestsOf = async (media: string) =>
  Object.fromEntries(await Promise.all((await readdir(media)).sort().map(async (file) => [file, createHash("sha256").update(await readFile(join(media, file))).digest("hex")])))

const firstPacketOf = async (base: string, rendition: string, segment: number) => {
  const [init, media] = await Promise.all([`init.mp4`, `${segment}.m4s`].map(async (file) => new Uint8Array(await (await fetch(`${base}/${rendition}/${file}`)).arrayBuffer())))
  using input = new Input({ source: new BufferSource(new Uint8Array([...init!, ...media!])), formats: ALL_FORMATS })
  return await new EncodedPacketSink((await input.getTracks())[0]!).getFirstPacket()
}

describe("a video file encoded into an ABR ladder and served by the origin", () => {
  it("serves three video renditions and the audio as HLS and DASH, cut on the encode's key frames, from bytes that are the same on every encode", { timeout: 600_000 }, async () => {
    const runs = [started(), started()] as const
    try {
      const [first, second] = await Promise.all(runs)
      const digests = await digestsOf(first.media)
      assert.deepStrictEqual(Object.keys(digests), ["144p.mp4", "240p.mp4", "360p.mp4", "aac.mp4"])
      assert.deepStrictEqual(await digestsOf(second.media), digests, "two encodes of one source differ")

      const master = await (await fetch(first.hls)).text()
      assert.deepStrictEqual([...master.matchAll(/RESOLUTION=(\d+x\d+)/g)].map(([, size]) => size), ["640x360", "428x240", "256x144"])
      const bandwidths = [...master.matchAll(/[:,]BANDWIDTH=(\d+)/g)].map(([, bandwidth]) => Number(bandwidth))
      for (const [at, bitrate] of [800_000, 400_000, 150_000].entries()) {
        assert.isBelow(bandwidths[at]!, 1.5 * (bitrate + 128_000), `v${at} is encoded at its rung's bitrate`)
      }
      assert.include(master, `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a0",URI="a0/index.m3u8"`)

      const mpd = await (await fetch(first.dash)).text()
      const representations = [...mpd.matchAll(/<Representation ([^>]*)>/g)].map(([, attributes]) => [/id="(\w+)"/.exec(attributes!)?.[1], /height="(\d+)"/.exec(attributes!)?.[1]].join(" "))
      assert.deepStrictEqual(representations, ["v0 360", "v1 240", "v2 144", "a0 "])
      assert.include(mpd, `contentType="audio"`)

      const base = first.hls.replace(/\/master\.m3u8$/, "")
      for (const rendition of ["v0", "v1", "v2"]) {
        const packet = (await firstPacketOf(base, rendition, 3))!
        assert.strictEqual(packet.type, "key", `${rendition}/3.m4s opens on a key frame`)
        assert.strictEqual(packet.timestamp, 4, `${rendition}/3.m4s starts at 4 s`)
      }
      assert.closeTo((await firstPacketOf(base, "a0", 3))!.timestamp, 4, 2048 / 48_000, "a0/3.m4s starts within two AAC frames of 4 s, its priming frame included")
    } finally {
      for (const run of await Promise.allSettled(runs)) {
        if (run.status === "fulfilled") run.value.child.kill("SIGTERM")
      }
    }
  })
})
