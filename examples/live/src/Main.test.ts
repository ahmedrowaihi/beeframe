import { type ChildProcess, spawn } from "node:child_process"
import { createSocket } from "node:dgram"
import { mkdtempSync, rmSync } from "node:fs"
import { type AddressInfo, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, Conversion, EncodedPacketSink, FilePathSource, FilePathTarget, Input, MpegTsOutputFormat, Output } from "mediabunny"

const source = join(process.env.REPOSITORY_ROOT!, "assets", "long.mp4")

/** Sorted: the origin lists tracks in the order their first pushes landed. */
const RUNGS = ["a0", "v0", "v1", "v2"]

interface Running {
  readonly child: ChildProcess
  readonly said: ReadonlyArray<string>
  readonly hls: string
  readonly dash: string
}

const started = (...froms: ReadonlyArray<string>): Promise<Running> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("Main.ts", import.meta.url)), ...froms], { stdio: ["ignore", "pipe", "inherit"] })
    const said: Array<string> = []
    child.once("exit", (code) => reject(new Error(`the example exited with ${code} before serving:\n${said.join("\n")}`)))
    createInterface({ input: child.stdout! }).on("line", (line) => {
      said.push(line)
      const dash = /^DASH (\S+)/.exec(line)?.[1]
      if (dash !== undefined) resolve({ child, said, hls: /^HLS {2}(\S+)/m.exec(said.join("\n"))![1]!, dash })
    })
  })

const text = async (url: string) => {
  const response = await fetch(url)
  return response.ok ? await response.text() : ""
}

const until = async (what: string, read: () => Promise<string>, holds: (text: string) => boolean, seconds: number) => {
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await sleep(250)) {
    const read_ = await read()
    if (holds(read_)) return read_
  }
  return assert.fail(`${what} within ${seconds} s`)
}

const listed = (playlist: string) => playlist.match(/^\d+\.m4s$/gm) ?? []

/** Each rung's last listed segment as the MPD places it: its file and its start on the rung's timeline. */
const placedIn = (mpd: string) =>
  [...mpd.matchAll(/<Representation id="(\w+)"[\s\S]*?timescale="(\d+)"[\s\S]*?<\/SegmentTimeline>([\s\S]*?)<\/SegmentList>/g)].map(([whole, id, timescale, urls]) => {
    const starts = [...whole.matchAll(/<S t="(\d+)"/g)].map(([, t]) => Number(t) / Number(timescale))
    const media = [...urls!.matchAll(/media="([^"]+)"/g)].map(([, file]) => file!)
    return { id: id!, file: media.at(-1)!, start: starts.at(-1)! }
  })

const firstPacketOf = async (base: string, rendition: string, file: string) => {
  const [init, media] = await Promise.all([`${rendition}/init.mp4`, file].map(async (path) => new Uint8Array(await (await fetch(`${base}/${path}`)).arrayBuffer())))
  using input = new Input({ source: new BufferSource(new Uint8Array([...init!, ...media!])), formats: ALL_FORMATS })
  return (await new EncodedPacketSink((await input.getTracks())[0]!).getFirstPacket())!
}

const opensWhereListed = async (dash: string) => {
  const base = dash.replace(/\/manifest\.mpd$/, "")
  const placed = placedIn(await text(dash))
  assert.deepStrictEqual(placed.map(({ id }) => id).sort(), RUNGS)
  for (const { file, id, start } of placed) {
    const packet = await firstPacketOf(base, id, file)
    assert.strictEqual(packet.type, "key", `${file} opens on a key frame`)
    assert.closeTo(packet.timestamp, start, id === "a0" ? 2048 / 48_000 : 0.001, `${file} starts where the MPD places it`)
  }
}

const freeUdpPort = async () => {
  const socket = createSocket("udp4")
  await new Promise<void>((bound) => socket.bind(0, "127.0.0.1", bound))
  const { port } = socket.address()
  await new Promise<void>((closed) => socket.close(closed))
  return port
}

const freeTcpPort = async () => {
  const server = createServer()
  await new Promise<void>((bound) => server.listen(0, "127.0.0.1", bound))
  /** SAFETY: a server listening on a TCP port states its address as an `AddressInfo`. */
  const { port } = server.address() as AddressInfo
  await new Promise<void>((closed) => server.close(() => closed()))
  return port
}

/**
 * The source remuxed to MPEG-TS by the fork, which interleaves its tracks packet by packet: `ffmpeg -re` reads a file in order,
 * and the mp4 stores about a second of one track per chunk, which holds the other track back past the loss bound.
 */
const asTransportStream = async (use: (file: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "live-rtmp-"))
  try {
    using input = new Input({ source: new FilePathSource(source), formats: ALL_FORMATS })
    const conversion = await Conversion.init({ input, output: new Output({ format: new MpegTsOutputFormat(), target: new FilePathTarget(join(dir, "long.ts")) }) })
    await conversion.execute()
    await use(join(dir, "long.ts"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The ffmpeg CLI publishing over RTMP, started again while the example's listener is not yet up, and stopped with `q`, which closes its connection cleanly. */
const rtmpPublishing = (url: string, file: string) => {
  let publisher: ChildProcess | undefined
  const published = new Promise<number | null>((exited, failed) => {
    const attempt = () => {
      const began = performance.now()
      publisher = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-i", file, "-c:v", "copy", "-c:a", "aac", "-f", "flv", url], { stdio: ["pipe", "inherit", "inherit"] })
      publisher.once("error", failed)
      publisher.once("exit", (code) => code !== 0 && performance.now() - began < 2000 ? void setTimeout(attempt, 250) : exited(code))
    }
    attempt()
  })
  return {
    stop: () => {
      publisher?.stdin?.end("q")
      return published
    },
    kill: () => publisher?.kill("SIGTERM")
  }
}

/** An `RtmpSource` waiting for a publisher keeps the example running past `SIGTERM` until its `connectTimeout`, so an RTMP run is killed. */
const killed = (running: Running) => running.child.kill("SIGKILL")

const mediaOf = (running: Running) => `${running.hls.replace(/master\.m3u8$/, "")}v0/index.m3u8`

/** The media playlist lists `segments` more than it did, with no `EXT-X-ENDLIST` and no `EXT-X-DISCONTINUITY`, and the MPD keeps one Period. */
const grows = async (running: Running, segments: number) => {
  const newestOf = (playlist: string) => Number(listed(playlist).at(-1)?.split(".")[0] ?? -1)
  const from = newestOf(await text(mediaOf(running)))
  const grown = await until(`${segments} more segments listed`, () => text(mediaOf(running)), (playlist) => newestOf(playlist) >= from + segments, 15 + 3 * segments)
  assert.notInclude(grown, "#EXT-X-ENDLIST")
  assert.notInclude(grown, "#EXT-X-DISCONTINUITY")
  assert.lengthOf([...(await text(running.dash)).matchAll(/<Period/g)], 1)
}

const publishing = (port: number) => {
  const publisher = spawn(process.execPath, [fileURLToPath(new URL("Publish.ts", import.meta.url)), source, `srt://127.0.0.1:${port}?mode=caller`], { stdio: ["ignore", "inherit", "inherit"] })
  return { publisher, published: new Promise((exited) => publisher.once("exit", exited)) }
}

const servesUntilStopped = async (running: Running, stop: () => void | Promise<void>) => {
  const media = mediaOf(running)
  const before = await until("three segments listed", () => text(media), (playlist) => listed(playlist).length >= 3, 30)
  const grown = await until("the playlist grows", () => text(media), (playlist) => listed(playlist).at(-1) !== listed(before).at(-1), 10)
  assert.notInclude(grown, "#EXT-X-ENDLIST")
  assert.isAbove(Number(listed(grown).at(-1)!.split(".")[0]), Number(listed(before).at(-1)!.split(".")[0]))

  const mpd = await text(running.dash)
  assert.include(mpd, `type="dynamic"`)
  assert.include(mpd, "minimumUpdatePeriod")
  assert.deepStrictEqual([...mpd.matchAll(/<Representation id="(\w+)"/g)].map(([, id]) => id).sort(), RUNGS)
  assert.sameMembers([...(await text(running.hls)).matchAll(/RESOLUTION=(\d+x\d+)/g)].map(([, size]) => size), ["640x360", "428x240", "256x144"])
  await opensWhereListed(running.dash)

  await stop()
  await opensWhereListed(running.dash)
  await until("the media playlist ends", () => text(media), (playlist) => playlist.includes("#EXT-X-ENDLIST"), 15)
  const ended = await until("the MPD ends", () => text(running.dash), (text_) => text_.includes("mediaPresentationDuration") && !text_.includes("minimumUpdatePeriod"), 15)
  assert.include(ended, `type="dynamic"`)
  await opensWhereListed(running.dash)
  assert.include(running.said[0]!, "prefer-hardware")
}

describe("a live feed encoded live and pushed to the receiver the origin serves", () => {
  it("serves a file played as a live feed as a growing ladder over HLS and DASH whose segments open on key frames where listed, and ends it when the encoder stops", { timeout: 120_000 }, async () => {
    const running = await started(source)
    try {
      await servesUntilStopped(running, () => void running.child.kill("SIGINT"))
    } finally {
      running.child.kill("SIGTERM")
    }
  })

  it("serves another channel's live HLS stream the same way, keeps the channel going on the slate once that origin stops, and ends it when stopped", { timeout: 120_000 }, async () => {
    const upstream = await started(source)
    await until("the upstream lists a segment", () => text(mediaOf(upstream)), (playlist) => listed(playlist).length > 0, 30)
    const running = await started(upstream.hls)
    try {
      await servesUntilStopped(running, async () => {
        upstream.child.kill("SIGTERM")
        await grows(running, 3)
        running.child.kill("SIGINT")
      })
    } finally {
      upstream.child.kill("SIGTERM")
      running.child.kill("SIGTERM")
    }
  })

  it("serves an SRT feed an encoder publishes to it the same way, keeps the channel going on the slate once the encoder stops publishing, and ends it when stopped", { timeout: 120_000 }, async () => {
    const port = await freeUdpPort()
    const running = await started(`srt://127.0.0.1:${port}?mode=listener`)
    const { published, publisher } = publishing(port)
    try {
      await servesUntilStopped(running, async () => {
        publisher.kill("SIGINT")
        assert.strictEqual(await published, 0)
        await grows(running, 3)
        running.child.kill("SIGINT")
      })
      await until("the example says the channel ended", async () => running.said.join("\n"), (said) => said.includes("ended"), 15)
    } finally {
      publisher.kill("SIGTERM")
      running.child.kill("SIGTERM")
    }
  })

  it("serves a RIST main profile feed librist's ristsender relays from the ffmpeg CLI the same way, keeps the channel going on the slate once the sender stops, and ends it when stopped", { timeout: 120_000 }, () =>
    asTransportStream(async (file) => {
      let port = await freeUdpPort()
      while (port % 2 === 1) port = await freeUdpPort()
      const udp = await freeUdpPort()
      const running = await started(`rist://127.0.0.1:${port}`)
      const relaying = spawn("ristsender", ["-p", "1", "-i", `udp://127.0.0.1:${udp}`, "-o", `rist://127.0.0.1:${port}`], { stdio: "ignore" })
      const sender = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-i", file, "-c", "copy", "-f", "mpegts", `udp://127.0.0.1:${udp}?pkt_size=1316`], { stdio: ["ignore", "inherit", "inherit"] })
      try {
        await servesUntilStopped(running, async () => {
          sender.kill("SIGINT")
          await grows(running, 3)
          running.child.kill("SIGINT")
        })
        await until("the example says the channel ended", async () => running.said.join("\n"), (said) => said.includes("ended"), 15)
      } finally {
        sender.kill("SIGTERM")
        relaying.kill("SIGTERM")
        running.child.kill("SIGTERM")
      }
    }))

  it("serves an RTMP feed the ffmpeg CLI publishes to it the same way, keeps the channel going on the slate once the publisher stops, and ends it when stopped", { timeout: 120_000 }, () =>
    asTransportStream(async (file) => {
      const url = `rtmp://127.0.0.1:${await freeTcpPort()}/live/key`
      const running = await started(url)
      const publisher = rtmpPublishing(url, file)
      try {
        await servesUntilStopped(running, async () => {
          assert.strictEqual(await publisher.stop(), 0)
          await grows(running, 3)
          running.child.kill("SIGINT")
        })
        await until("the example says the channel ended", async () => running.said.join("\n"), (said) => said.includes("ended"), 15)
      } finally {
        publisher.kill()
        killed(running)
      }
    }))

  it("fails over from a lost RTMP primary to an SRT backup and back to the primary when it publishes again, on one timeline", { timeout: 180_000 }, () =>
    asTransportStream(async (file) => {
      const [primary, backup] = [`rtmp://127.0.0.1:${await freeTcpPort()}/live/key`, await freeUdpPort()]
      const running = await started(primary, `srt://127.0.0.1:${backup}?mode=listener`)
      const primaries = [rtmpPublishing(primary, file)]
      const { publisher } = publishing(backup)
      try {
        await servesUntilStopped(running, async () => {
          assert.strictEqual(await primaries[0]!.stop(), 0)
          await grows(running, 3)
          primaries.push(rtmpPublishing(primary, file))
          await grows(running, 4)
          running.child.kill("SIGINT")
        })
      } finally {
        primaries.forEach((primary_) => primary_.kill())
        publisher.kill("SIGTERM")
        killed(running)
      }
    }))

  it("fails over from a lost SRT primary to its backup, to the slate when both are lost, and back to the primary when it publishes again, on one timeline", { timeout: 180_000 }, async () => {
    const [primary, backup] = [await freeUdpPort(), await freeUdpPort()]
    const running = await started(`srt://127.0.0.1:${primary}?mode=listener`, `srt://127.0.0.1:${backup}?mode=listener`)
    const publishers = [publishing(primary), publishing(backup)]
    try {
      await servesUntilStopped(running, async () => {
        publishers[0]!.publisher.kill("SIGINT")
        await grows(running, 3)
        publishers[1]!.publisher.kill("SIGINT")
        await grows(running, 3)
        publishers.push(publishing(primary))
        await grows(running, 4)
        running.child.kill("SIGINT")
      })
    } finally {
      publishers.forEach(({ publisher }) => publisher.kill("SIGTERM"))
      running.child.kill("SIGTERM")
    }
  })
})
