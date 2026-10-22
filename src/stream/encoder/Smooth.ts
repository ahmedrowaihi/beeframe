import { bytesOfHex, concat } from "beeframe/base/Bytes"
import { boxAt } from "beeframe/scte35/Emsg"
import { buildTfxdBox, getSegmentDecodeTime, insertBoxesIntoTraf, removeIsobmffBoxes } from "mediabunny"

/** The Live Server Manifest Box's extended type (MS-SSTR Smooth Streaming ingest). */
const LIVE_SERVER_MANIFEST = bytesOfHex("a5d40b30e81411ddba2f0800200c9a66")!

const sizedOf = (type: string, body: Uint8Array) => {
  const box = new Uint8Array(8 + body.length)
  new DataView(box.buffer).setUint32(0, box.length)
  box.set(new TextEncoder().encode(type), 4)
  box.set(body, 8)
  return box
}

/** One track as the SMIL of a Live Server Manifest Box names it. @internal */
export interface SmoothTrack {
  readonly name: string
  readonly kind: "video" | "audio"
  readonly trackId: number
  readonly bitrate: number
}

/** The SMIL 2.0 switch a Smooth Streaming encoder states its tracks in, each `Streams(<name>)` with its `trackID` and `trackName`. @internal */
export const smoothManifestOf = (tracks: ReadonlyArray<SmoothTrack>) =>
  [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<smil xmlns="http://www.w3.org/2001/SMIL20/Language">`,
    `<head><meta name="creator" content="beeframe"/></head>`,
    `<body><switch>`,
    ...tracks.map(({ bitrate, kind, name, trackId }) => `<${kind} src="Streams(${name})" systemBitrate="${Math.round(bitrate)}"><param name="trackID" value="${trackId}" valuetype="data"/><param name="trackName" value="${name}" valuetype="data"/></${kind}>`),
    `</switch></body>`,
    `</smil>`
  ].join("\n")

/** A CMAF init (`ftyp`, `moov`) as the head of a Smooth ingest stream: the `ftyp`, the Live Server Manifest Box, then the `moov`. @internal */
export const smoothHeaderOf = (init: Uint8Array, manifest: string) => {
  const ftyp = boxAt(init, 0)
  if (ftyp?.type !== "ftyp") throw new Error("a CMAF init opens with its ftyp")
  const box = sizedOf("uuid", concat(LIVE_SERVER_MANIFEST, new Uint8Array(4), new TextEncoder().encode(manifest)))
  return concat(init.subarray(0, ftyp.size), box, init.subarray(ftyp.size))
}

/** A CMAF segment of track `trackId` as a Smooth ingest fragment: its `moof` and `mdat` alone, a `tfxd` of its decode time and `duration`, in its track's timescale, in its `traf`. @internal */
export const smoothFragmentOf = (segment: Uint8Array, trackId: number, duration: number) => {
  const time = getSegmentDecodeTime(segment)
  if (time === null) throw new Error("a CMAF segment states its decode time in its traf")
  return insertBoxesIntoTraf(removeIsobmffBoxes(segment, ["styp", "sidx", "emsg", "prft"]), trackId, [buildTfxdBox({ time, duration })])
}
