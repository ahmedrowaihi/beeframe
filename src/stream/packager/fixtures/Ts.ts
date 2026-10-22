import { bytesOfHex, concat } from "beeframe/base/Bytes"
import assert from "node:assert/strict"
import { createDecipheriv } from "node:crypto"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from "mediabunny"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { isMpegTs, pesTimesOf, pidOf, sectionAt, startsUnit } from "beeframe/ts"
import { packetsOf, payloadOf } from "beeframe/ts/fixtures/Packets"

export const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
export const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
export const rotated = bytesOfHex("303132333435363738393a3b3c3d3e3f")!
export const protection = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })

export const KEY_SERVER = "https://keys.example/k/"

export const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

export const decrypted = (sealed: Uint8Array, key: Uint8Array, iv: Uint8Array) => {
  const decipher = createDecipheriv("aes-128-cbc", key, iv)
  return new Uint8Array([...decipher.update(sealed), ...decipher.final()])
}

/** Each segment with the `EXT-X-KEY` in force at it, as RFC 8216bis 4.4.4.4 applies one until the next. */
export const keysOf = (playlist: string) => {
  let current: Partial<Record<string, string>> = {}
  return playlist.split("\n").flatMap((line) => {
    if (line.startsWith("#EXT-X-KEY:")) {
      current = Object.fromEntries(
        [...line.slice("#EXT-X-KEY:".length).matchAll(/([A-Z-]+)=("[^"]*"|[^,]*)/g)].map(([, name, value]) => [name!, value!.replace(/^"|"$/g, "")])
      )
      return []
    }
    return /^\d+\.ts$/.test(line) ? [{ segment: line, method: current.METHOD, uri: current.URI, iv: current.IV }] : []
  })
}

export const sectionOf = (packet: Uint8Array) => packet.subarray(sectionAt(packet, 0))

/** ISO/IEC 13818-1 2.4.2.6: no data stays in the T-STD's buffers longer than a second, so a frame decodes within one of showing. */
export const decodable = (times: ReadonlyArray<{ readonly pts: number; readonly dts: number }>) => {
  for (const [at, { pts, dts }] of times.entries()) {
    assert.ok(dts <= pts, `frame ${at} decodes after it is shown`)
    assert.ok(pts - dts < TICKS_PER_SECOND, `frame ${at} waits ${(pts - dts) / TICKS_PER_SECOND} s to be shown`)
    if (at > 0) assert.ok(dts > times[at - 1]!.dts, `frame ${at} decodes before the one ahead of it`)
  }
}

/** ISO/IEC 13818-1 2.4.4: the PAT on PID 0 names the PMT's PID, and the first PES after it states a 33-bit PTS. */
export const transportOf = (ts: Uint8Array) => {
  const packets = packetsOf(ts)
  const pat = packets.find((packet) => pidOf(packet, 0) === 0 && startsUnit(packet, 0))
  const patSection = pat === undefined ? undefined : sectionOf(pat)
  const pmtPid = patSection === undefined ? undefined : ((patSection[10]! & 0x1f) << 8) | patSection[11]!
  const pmt = packets.find((packet) => pidOf(packet, 0) === pmtPid && startsUnit(packet, 0))
  const pes = packets.find((packet) => pidOf(packet, 0) !== 0 && pidOf(packet, 0) !== pmtPid && startsUnit(packet, 0))
  const pts = pes === undefined ? undefined : pesTimesOf(payloadOf(pes))?.pts
  return {
    whole: isMpegTs(ts),
    patTable: patSection?.[0],
    pmtTable: pmt === undefined ? undefined : sectionOf(pmt)[0],
    seconds: pts === undefined ? undefined : pts / TICKS_PER_SECOND
  }
}

/** Where a CMAF segment starts on the stream's timeline, read from its own first packet. */
export const cmafStartOf = async (init: Uint8Array, segment: Uint8Array) => {
  const input = new Input({ source: new BufferSource(concat(init, segment)), formats: ALL_FORMATS })
  try {
    const [track] = await input.getTracks()
    return (await new EncodedPacketSink(track!).getFirstPacket())!.timestamp
  } finally {
    input.dispose()
  }
}

export const tsCodecOf = async (ts: Uint8Array) => {
  const input = new Input({ source: new BufferSource(ts), formats: ALL_FORMATS })
  try {
    const track = await input.getPrimaryVideoTrack() ?? await input.getPrimaryAudioTrack()
    return { format: await input.getFormat(), codec: await track?.getCodec() }
  } finally {
    input.dispose()
  }
}
