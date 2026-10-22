/**
 * What a rendition is like, for the two questions that keep coming up about one.
 *
 * `node tools/conformance/rendition.ts <file.mp4> [threshold]`
 *
 * NAL SIZES, and the share of slice bytes in NALs at or above `threshold` (1024 by default, mediabunny's
 * native-cipher threshold before it became 256). A proxy for which encryption path a rendition's bytes
 * take: the library decides on subsample runs and only instrumentation inside `crypt()` sees those, but
 * NAL size is what drives run size. Cross-checked against that instrumentation on five renditions and
 * agreed within 1.5 points, slightly pessimistic — the residual is slice-header bytes, which count in a
 * NAL total and are never crypted. It counts VIDEO-track bytes; `crypt()` counts every track, so its
 * share has audio in the denominator and the two coincide only when there is no audio.
 *
 * Read byte share as a regime indicator, never as a payoff predictor. It overstates a win, by a factor
 * that is itself not constant: at 554 B/frame a threshold change recovered 46 points of share for 20%
 * of time, at 378 B/frame 83 points for 29%. Payoff per recovered point falls as you go deeper, since
 * the marginal bytes sit in ever-smaller runs where per-call cipher setup takes more of the gain.
 *
 * CLEAR SHARE, the fraction of a segment's payload that still travels unencrypted under each scheme.
 * Run it when choosing a scheme for content carrying a forensic A/B watermark: whatever is byte-identical
 * between two variants can be located by anyone holding both, with no key and no licence. `cbcs` is
 * pattern encryption — the `tenc` box states it literally, crypt 1 skip 9 for video — so ~89% of a
 * protected range is clear by construction on every rung of a ladder, which no IV separation can fix.
 * `cenc` ciphers the whole protected range and measures 0.8% clear at 9449 B/frame rising to 4.8% at
 * 378, because a short slice's clear header and the 16-byte alignment of its encrypted range are a
 * larger fraction of it. So the bottom rung of a ladder is both the most expensive to encrypt and the
 * worst at hiding a mark. The advantage survives: 4.8% against 88.0% at the worst rung.
 *
 * This measures concealment from a keyless observer, which is defence in depth. Two colluding
 * subscribers can diff decrypted content whatever the scheme; anti-collusion coding carries the actual
 * security.
 *
 * Segments are compared by `mdat` payload, not whole: encryption inserts `senc`/`saiz`/`saio`, so a
 * positional comparison of whole segments misaligns everything after them and reports nothing.
 */
import { bytesOfHex } from "beeframe/base/Bytes"
import { readFileSync } from "node:fs"
import { iterateIsobmffBoxes } from "mediabunny"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { type Stream, streamsOf } from "beeframe/packager/Stream"
import { fileFetch, fileUrl } from "./files.ts"

const file = process.argv[2]
if (file === undefined) throw new Error("usage: rendition.ts <file.mp4> [threshold]")
const threshold = Number(process.argv[3] ?? 1024)

const mdatsOf = (bytes: Uint8Array) => {
  const found: Array<Uint8Array> = []
  for (const box of iterateIsobmffBoxes(bytes)) {
    if (box.type === "mdat") found.push(bytes.subarray(box.start + box.headerSize, box.start + box.size))
  }
  return found
}

const nalSizesIn = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const sizes: Array<number> = []
  for (const box of iterateIsobmffBoxes(bytes)) {
    if (box.type !== "mdat") continue
    const end = box.start + box.size
    let at = box.start + box.headerSize
    while (at + 4 <= end) {
      const length = view.getUint32(at)
      if (length === 0 || at + 4 + length > end) break
      sizes.push(length)
      at += 4 + length
    }
  }
  return sizes
}

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!

/** One segment as this origin would serve it, clear or under a scheme. */
const segmentOf = async (scheme: "cbcs" | "cenc" | undefined) => {
  const protection = staticProtection({ scheme: scheme ?? "cenc", kid, key, systems: ["clearkey"] })
  const clear: Stream = { source: { files: [fileUrl(file)] } }
  const stream: Stream = scheme === undefined
    ? clear
    : { ...clear, protection: (tracks) => ({ ...protection, keys: tracks.map((trackId) => ({ trackId, kid, key })) }) }
  const origin = serve({ ...SERVE_DEFAULTS, fetch: fileFetch, streamOf: streamsOf({ t1: stream }) })
  const response = await origin.fetch(new Request("http://origin.test/t1/v0/1.m4s"))
  const payload = mdatsOf(new Uint8Array(await response.arrayBuffer()))[0]
  await origin.close()
  if (payload === undefined) throw new Error("the response carried no mdat")
  return payload
}

const sizes = nalSizesIn(new Uint8Array(readFileSync(file)))
const total = sizes.reduce((sum, each) => sum + each, 0)
const big = sizes.filter((each) => each >= threshold)
const bigBytes = big.reduce((sum, each) => sum + each, 0)
const sorted = [...sizes].sort((a, b) => a - b)
console.log(`${file}\n`)
console.log(
  `NALs ${sizes.length}, median ${sorted[sorted.length >> 1] ?? 0} B, ` +
  `calls >=${threshold} ${(100 * big.length / sizes.length).toFixed(1)}%, bytes >=${threshold} ${(100 * bigBytes / total).toFixed(1)}%`
)

const clear = await segmentOf(undefined)
for (const scheme of ["cenc", "cbcs"] as const) {
  const sealed = await segmentOf(scheme)
  if (sealed.length !== clear.length) {
    console.log(`${scheme}: payload ${sealed.length} against ${clear.length} clear — not length-preserving, cannot align`)
    continue
  }
  let same = 0
  for (let at = 0; at < clear.length; at++) if (clear[at] === sealed[at]) same += 1
  console.log(`${scheme}: ${same} of ${clear.length} payload bytes unchanged (${(100 * same / clear.length).toFixed(1)}% travels in the clear)`)
}
