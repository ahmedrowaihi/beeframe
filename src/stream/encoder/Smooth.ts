import { bytesOfHex, concat } from "beeframe/base/Bytes"
import { type Clock, slept, TaggedError } from "beeframe/gen/Gen"
import { boxAt } from "beeframe/scte35/Emsg"
import { buildTfxdBox, insertBoxesIntoTraf, removeIsobmffBoxes } from "mediabunny"

/** The Smooth Streaming ingest server refused a track's POST, or answered it before the stream ended. */
export class SmoothPushRefused extends TaggedError("SmoothPushRefused")<{ readonly error: string; readonly url: string; readonly status: number }> {}

/** A track's POST held more than `backlogBytes` its server had not read: it is dropped and opened again after the reconnect wait. */
export class SmoothPushBehind extends TaggedError("SmoothPushBehind")<{ readonly error: string; readonly url: string; readonly backlogBytes: number }> {}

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

/** The first box of `type` among the children of `bytes` from `from` to `to`, as an offset and header. */
const childOf = (bytes: Uint8Array, from: number, to: number, type: string) => {
  for (let at = from; at < to;) {
    const box = boxAt(bytes, at)
    if (box === null) return undefined
    if (box.type === type) return { at, ...box }
    at += box.size
  }
  return undefined
}

/** A CMAF segment's first `traf`'s track_ID and `tfdt` base media decode time. @internal */
export const fragmentTimingOf = (segment: Uint8Array) => {
  const moof = childOf(segment, 0, segment.length, "moof")
  const traf = moof === undefined ? undefined : childOf(segment, moof.at + moof.header, moof.at + moof.size, "traf")
  const tfhd = traf === undefined ? undefined : childOf(segment, traf.at + traf.header, traf.at + traf.size, "tfhd")
  const tfdt = traf === undefined ? undefined : childOf(segment, traf.at + traf.header, traf.at + traf.size, "tfdt")
  if (tfhd === undefined || tfdt === undefined) throw new Error("a CMAF segment states its track and decode time in its traf")
  const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength)
  const time = segment[tfdt.at + 8] === 1 ? Number(view.getBigUint64(tfdt.at + 12)) : view.getUint32(tfdt.at + 12)
  return { trackId: view.getUint32(tfhd.at + 12), time }
}

/** A CMAF segment as a Smooth ingest fragment: its `moof` and `mdat` alone, a `tfxd` of its decode time and `duration`, in its track's timescale, in its `traf`. @internal */
export const smoothFragmentOf = (segment: Uint8Array, duration: number) => {
  const { time, trackId } = fragmentTimingOf(segment)
  return insertBoxesIntoTraf(removeIsobmffBoxes(segment, ["styp", "sidx", "emsg", "prft"]), trackId, [buildTfxdBox({ time, duration })])
}

/** What one track's Smooth ingest stream is POSTed to and how it reconnects and is held. @internal */
export interface SmoothStreamOptions {
  readonly url: string
  readonly push: (request: Request) => Promise<Response>
  readonly clock: Clock
  readonly reconnectSeconds: number
  readonly backlogBytes: number
  readonly drainSeconds: number
  readonly onError: (error: Error) => void
}

/**
 * One track's Smooth Streaming ingest: one long-lived chunked POST to `url` through `push`, opened at the first
 * fragment with the header `headerOf` gives for it, every fragment after it written to the same body. A refusal, an
 * early answer, a network error or a backlog past `backlogBytes` is reported and drops the POST, which the next fragment
 * `reconnectSeconds` later, on `clock`, opens again with its header. `close` ends the body and awaits the answer for `drainSeconds` at most.
 * @internal
 */
export const smoothStreamOf = ({ backlogBytes, clock, drainSeconds, onError, push, reconnectSeconds, url }: SmoothStreamOptions) => {
  let open: { readonly body: ReadableStreamDefaultController<Uint8Array>; readonly answered: Promise<void>; dropped: boolean } | undefined
  let reconnectAt = -Infinity
  const drop = (error: Error) => {
    if (open === undefined || open.dropped) return
    open.dropped = true
    open = undefined
    reconnectAt = clock.now() + reconnectSeconds * 1000
    onError(error)
  }
  const connect = (header: Uint8Array) => {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => void (body = controller) }, new ByteLengthQueuingStrategy({ highWaterMark: backlogBytes }))
    const connection = { body: body!, answered: Promise.resolve(), dropped: false }
    connection.answered = push(new Request(url, { method: "POST", body: stream, duplex: "half", headers: { "Content-Type": "video/mp4" } })).then(
      async (response) => {
        if (connection.dropped) return
        if (!response.ok) return drop(new SmoothPushRefused({ url, status: response.status, error: await response.text() }))
        if (open === connection) open = undefined
      },
      (error: Error) => drop(error)
    )
    open = connection
    connection.body.enqueue(header)
  }
  return {
    send: (headerOf: () => Uint8Array, fragment: Uint8Array) => {
      if (open === undefined && clock.now() < reconnectAt) return
      if (open === undefined) connect(headerOf())
      open?.body.enqueue(fragment)
      if (open !== undefined && open.body.desiredSize !== null && open.body.desiredSize < 0) {
        open.body.error(new Error("behind"))
        drop(new SmoothPushBehind({ url, backlogBytes, error: `${url} held more than ${backlogBytes} bytes unread` }))
      }
    },
    close: async () => {
      const closing = open
      if (closing === undefined) return
      closing.body.close()
      const drained = new AbortController()
      await Promise.race([closing.answered, slept(clock, drainSeconds * 1000, drained.signal).catch(() => undefined)]).finally(() => drained.abort())
    }
  }
}
