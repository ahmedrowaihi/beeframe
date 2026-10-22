import { concat, utf8Of } from "beeframe/base/Bytes"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
/** Seconds on the presentation timeline; `message` is the whole event payload. */
export interface InbandEvent {
  readonly scheme: string
  readonly id: number
  readonly presentation: number
  readonly duration: number
  readonly message: Uint8Array
}

/** ISO/IEC 23009-1 5.10.3.3 `emsg` version 1, which SCTE 214-1 7.7.3 requires: times in `timescale`, value empty, `scheme` an ASCII URI. */
export const emsgOf = ({ duration, id, message, presentation, scheme }: InbandEvent, timescale: number): Uint8Array => {
  const strings = Uint8Array.from(`${scheme}\0\0`, (char) => char.charCodeAt(0))
  const box = new Uint8Array(32 + strings.length + message.length)
  const view = new DataView(box.buffer)
  view.setUint32(0, box.length)
  box.set([0x65, 0x6d, 0x73, 0x67, 1], 4)
  view.setUint32(12, timescale)
  view.setBigUint64(16, BigInt(Math.round(presentation * timescale)))
  view.setUint32(24, Math.round(duration * timescale))
  view.setUint32(28, id)
  box.set(strings, 32)
  box.set(message, 32 + strings.length)
  return box
}

/** An `emsg` as read: `relative` when it was version 0, whose presentation is a delta from the segment's start. */
export interface ReadEvent extends InbandEvent {
  readonly relative: boolean
}

/**
 * Every `emsg` in a CMAF segment. ISO/IEC 23009-1 5.10.3.3 defines two layouts and both are read; the
 * presentation comes back in seconds either way.
 */
export const eventsIn = (bytes: Uint8Array): ReadonlyArray<ReadEvent> =>
  boxesOf(bytes, "emsg").flatMap(({ at, end, view }) => eventAt(view, bytes, at, end) ?? [])

interface Box {
  /** Where the box would open with an 8-byte header, so its fields sit at the same offsets after a `largesize`. */
  readonly at: number
  readonly end: number
  readonly view: DataView
}

/** ISO/IEC 14496-12 4.2: a box's header as read from its first bytes. */
export interface BoxHeader {
  readonly type: string
  /** The whole box in bytes, `largesize` when `size` is 1, and `Infinity` when 0: a box that runs to the end of the file. */
  readonly size: number
  /** 8, or 16 with a `largesize`. */
  readonly header: number
}

/** The header of the box at `at` in `bytes`, or `null` until the whole header is there. */
export const boxAt = (bytes: Uint8Array, at: number): BoxHeader | null => {
  if (at + 8 > bytes.length) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!)
  const size = view.getUint32(at)
  if (size === 0) return { type, size: Infinity, header: 8 }
  if (size > 1) return { type, size, header: 8 }
  return at + 16 > bytes.length ? null : { type, size: Number(view.getBigUint64(at + 8)), header: 16 }
}

/** A top-level box a `boxWalk` read whole, as a view of the bytes pushed. */
export interface WalkedBox {
  readonly type: string
  readonly bytes: Uint8Array
}

/** Why a `boxWalk` stopped: a box stating a size smaller than its own header, or a kept box stating more than its limit. */
export interface BoxRefusal {
  readonly reason: "undersize" | "oversize"
  readonly size: number
}

/** What one `boxWalk` push read: the kept boxes it completed, or the refusal that stopped the walk. */
export type Walked = { readonly boxes: ReadonlyArray<WalkedBox> } | { readonly refused: BoxRefusal }

/**
 * Top-level boxes read as their bytes arrive, whatever the chunk boundaries were. `push` returns each box
 * `keeps` names that these bytes completed and skips every other box without holding it; a kept box still
 * arriving is joined once its header's size has. A box stating a size smaller than its own header (zero
 * included, which would run to an end a stream has not got) or a kept box stating more than `limit` stops
 * the walk: that push returns the refusal, and nothing pushed after it is read.
 */
export const boxWalk = (keeps: (type: string) => boolean, limit: number) => {
  let pending: Array<Uint8Array> = []
  let length = 0
  let needed = 8
  let skip = 0
  let stopped = false

  const joined = () => {
    if (pending.length > 1) pending = [concat(...pending)]
    return pending[0] ?? new Uint8Array(0)
  }

  const stop = (refusal: BoxRefusal): Walked => {
    stopped = true
    pending = []
    length = 0
    return { refused: refusal }
  }

  return {
    push: (chunk: Uint8Array): Walked => {
      const skipped = Math.min(skip, chunk.length)
      skip -= skipped
      if (stopped || skipped === chunk.length) return { boxes: [] }
      pending.push(chunk.subarray(skipped))
      length += chunk.length - skipped
      if (length < needed) return { boxes: [] }
      const held = joined()
      const found: Array<WalkedBox> = []
      let at = 0
      for (let box = boxAt(held, at); box !== null; box = boxAt(held, at)) {
        if (box.size < box.header || box.size === Infinity) return stop({ reason: "undersize", size: box.size })
        const kept = keeps(box.type)
        if (kept && box.size > limit) return stop({ reason: "oversize", size: box.size })
        if (at + box.size > held.length) {
          if (kept) break
          skip = at + box.size - held.length
          at = held.length
          break
        }
        if (kept) found.push({ type: box.type, bytes: held.subarray(at, at + box.size) })
        at += box.size
      }
      const rest = held.slice(at)
      pending = rest.length === 0 ? [] : [rest]
      length = rest.length
      const next = boxAt(rest, 0)
      if (next !== null) needed = next.size
      else needed = rest.length < 8 ? 8 : 16
      return { boxes: found }
    }
  }
}

/** AOM's Carriage of ID3 Timed Metadata in CMAF: an `emsg` version 1 whose message is a whole ID3v2 tag. */
export const ID3_SCHEME = "https://aomedia.org/emsg/ID3"

/** DASH-IF Live Media Ingest gives the last segment of a track the `lmsg` brand: nothing follows it until a new init. */
export const LAST_SEGMENT_BRAND = "lmsg"

const boxesOf = (bytes: Uint8Array, type: string): ReadonlyArray<Box> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return placedBoxesOf(bytes, type).map(({ body, end }) => ({ at: body - 8, end, view }))
}

const placedBoxesOf = (bytes: Uint8Array, type: string): ReadonlyArray<{ readonly body: number; readonly end: number }> => {
  const found: Array<{ readonly body: number; readonly end: number }> = []
  let at = 0
  for (let box = boxAt(bytes, at); box !== null; box = boxAt(bytes, at)) {
    const size = Math.min(box.size, bytes.length - at)
    if (size < box.header || (box.size !== Infinity && at + box.size > bytes.length)) break
    if (box.type === type) found.push({ body: at + box.header, end: at + size })
    at += size
  }
  return found
}

/** The body of every top-level box of `type`, a box of size 0 running to the end; a length that does not fit ends the walk. */
export const childrenOf = (bytes: Uint8Array, type: string): ReadonlyArray<Uint8Array> =>
  placedBoxesOf(bytes, type).map(({ body, end }) => bytes.subarray(body, end))

const stringsAt = (bytes: Uint8Array, from: number, end: number, count: number) => {
  const read: Array<string> = []
  let at = from
  for (let each = 0; each < count; each++) {
    const terminator = bytes.indexOf(0, at)
    if (terminator === -1 || terminator >= end) return undefined
    read.push(utf8Of(bytes.subarray(at, terminator)))
    at = terminator + 1
  }
  return { read, after: at }
}

const eventAt = (view: DataView, bytes: Uint8Array, at: number, end: number): ReadEvent | undefined => {
  const version = bytes[at + 8]
  if (version === 1) {
    if (at + 32 > end) return undefined
    const timescale = view.getUint32(at + 12)
    if (timescale === 0) return undefined
    const read = stringsAt(bytes, at + 32, end, 2)
    if (read === undefined) return undefined
    return {
      scheme: read.read[0]!,
      id: view.getUint32(at + 28),
      presentation: Number(view.getBigUint64(at + 16)) / timescale,
      duration: view.getUint32(at + 24) / timescale,
      message: bytes.subarray(read.after, end),
      relative: false
    }
  }
  if (version !== 0) return undefined
  const read = stringsAt(bytes, at + 12, end, 2)
  if (read === undefined || read.after + 16 > end) return undefined
  const timescale = view.getUint32(read.after)
  if (timescale === 0) return undefined
  return {
    scheme: read.read[0]!,
    id: view.getUint32(read.after + 12),
    presentation: view.getUint32(read.after + 4) / timescale,
    duration: view.getUint32(read.after + 8) / timescale,
    message: bytes.subarray(read.after + 16, end),
    relative: true
  }
}

/**
 * One event as an event message track carries it. ISO/IEC 23001-18 6.1 states the time as a delta from
 * the *enclosing sample*, which is why this is separate from `InbandEvent`: only the caller places it.
 */
export interface TrackedEvent {
  readonly scheme: string
  readonly value: string
  readonly id: number
  /** Seconds from the enclosing sample's own presentation time; negative for an event already begun. */
  readonly delta: number
  readonly duration: number
  readonly message: Uint8Array
}

/**
 * Every event in one sample of an event message track (ISO/IEC 23001-18); `emeb` returns nothing rather
 * than failing. `timescale` is the track's, and the payload comes back as written — no splice is read.
 */
export const instancesIn = (bytes: Uint8Array, timescale: number): ReadonlyArray<TrackedEvent> =>
  timescale <= 0 ? [] : boxesOf(bytes, "emib").flatMap(({ at, end, view }) => instanceAt(view, bytes, at, end, timescale) ?? [])

/**
 * Every event an event message track's segment carries, each with `at`, its enclosing sample's presentation time in the
 * track's timescale: the `tfdt`, the durations of the samples before it and its composition offset. A sample's bytes are
 * found from its `moof`, CMAF's `default-base-is-moof`, and a duration the `trun` leaves out is the `tfhd`'s default.
 */
export const trackedEventsIn = (segment: Uint8Array, timescale: number): ReadonlyArray<TrackedEvent & { readonly at: number }> =>
  placedBoxesOf(segment, "moof").flatMap(({ body, end }) => {
    const moof = segment.subarray(body - 8)
    return childrenOf(segment.subarray(body, end), "traf").flatMap((traf) => {
      const tfhd = childrenOf(traf, "tfhd")[0]
      const tfdt = childrenOf(traf, "tfdt")[0]
      if (tfhd === undefined || tfdt === undefined || tfhd.length < 8) return []
      const head = new DataView(tfhd.buffer, tfhd.byteOffset, tfhd.byteLength)
      const flags = head.getUint32(0) & 0xffffff
      const durationAt = 8 + (flags & 0x1 ? 8 : 0) + (flags & 0x2 ? 4 : 0)
      const defaultDuration = flags & 0x8 && durationAt + 4 <= tfhd.length ? head.getUint32(durationAt) : 0
      const dt = new DataView(tfdt.buffer, tfdt.byteOffset, tfdt.byteLength)
      let time = tfdt[0] === 1 ? Number(dt.getBigUint64(4)) : dt.getUint32(4)
      return childrenOf(traf, "trun").flatMap((trun) => {
        const view = new DataView(trun.buffer, trun.byteOffset, trun.byteLength)
        const runFlags = view.getUint32(0) & 0xffffff
        const signed = trun[0] === 1
        const count = view.getUint32(4)
        let at = 8
        let data = 0
        if (runFlags & 0x1) data = view.getInt32((at += 4) - 4)
        if (runFlags & 0x4) at += 4
        const found: Array<TrackedEvent & { readonly at: number }> = []
        for (let sample = 0; sample < count; sample++) {
          const duration = runFlags & 0x100 ? view.getUint32((at += 4) - 4) : defaultDuration
          const size = runFlags & 0x200 ? view.getUint32((at += 4) - 4) : 0
          if (runFlags & 0x400) at += 4
          let presented = time
          if (runFlags & 0x800) presented += signed ? view.getInt32((at += 4) - 4) : view.getUint32((at += 4) - 4)
          found.push(...instancesIn(moof.subarray(data, data + size), timescale).map((event) => ({ ...event, at: presented })))
          time += duration
          data += size
        }
        return found
      })
    })
  })

/** `FullBox` header is 12 bytes; then reserved, the signed delta, the duration and the id fill to 32. */
const instanceAt = (view: DataView, bytes: Uint8Array, at: number, end: number, timescale: number): TrackedEvent | undefined => {
  if (at + 32 > end) return undefined
  const read = stringsAt(bytes, at + 32, end, 2)
  if (read === undefined) return undefined
  return {
    scheme: read.read[0]!,
    value: read.read[1]!,
    id: view.getUint32(at + 28),
    delta: Number(view.getBigInt64(at + 16)) / timescale,
    duration: view.getUint32(at + 24) / timescale,
    message: bytes.subarray(read.after, end)
  }
}

/** The bodies of every box at `path`, each a child of the one before it, from the top level down. */
export const boxesAt = (bytes: Uint8Array, ...path: ReadonlyArray<string>): ReadonlyArray<Uint8Array> =>
  path.reduce<ReadonlyArray<Uint8Array>>((found, type) => found.flatMap((each) => childrenOf(each, type)), [bytes])

/** An `ftyp` or `styp` body's brands: the major brand, then each compatible brand after the minor version. */
export const brandsOf = (body: Uint8Array): ReadonlyArray<string> => {
  const text = utf8Of(body)
  return [text.slice(0, 4), ...(text.slice(8).match(/.{4}/gs) ?? [])]
}

/** A timed ID3 tag: its time in seconds (an MPEG-TS PES's PTS), and the tag. */
export interface Id3Tag {
  readonly time: number
  readonly data: Uint8Array
}

const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0))

const u32 = (...values: ReadonlyArray<number>) => {
  const bytes = new Uint8Array(4 * values.length)
  values.forEach((value, at) => new DataView(bytes.buffer).setUint32(4 * at, value))
  return bytes
}

const u64 = (value: number) => {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value))
  return bytes
}

const box = (type: string, ...body: ReadonlyArray<Uint8Array>) => {
  const content = concat(...body)
  return concat(u32(8 + content.length), ascii(type), content)
}

const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000)

/**
 * The init of an ISO/IEC 23001-18 event message track of AOM's ID3 scheme on a 90 kHz timescale, as MediaLive's CMAF
 * ingest pushes its `id3` track: a `meta` handler and a `urim` sample entry.
 */
const ID3_TRACK_INIT = concat(
  box("ftyp", ascii("cmaf"), u32(0), ascii("isomcmafcmfc")),
  box(
    "moov",
    box("mvhd", u32(0, 0, 0, TICKS_PER_SECOND, 0, 0x10000), Uint8Array.of(1, 0), new Uint8Array(10), MATRIX, new Uint8Array(24), u32(2)),
    box(
      "trak",
      box("tkhd", u32(3, 0, 0, 1, 0, 0, 0, 0, 0, 0), MATRIX, u32(0, 0)),
      box(
        "mdia",
        box("mdhd", u32(0, 0, 0, TICKS_PER_SECOND, 0), Uint8Array.of(0x55, 0xc4, 0, 0)),
        box("hdlr", u32(0, 0), ascii("meta"), new Uint8Array(13)),
        box(
          "minf",
          box("nmhd", u32(0)),
          box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
          box(
            "stbl",
            box("stsd", u32(0, 1), box("urim", new Uint8Array(6), Uint8Array.of(0, 1), box("uri ", u32(0), ascii(`${ID3_SCHEME}\0`)))),
            box("stts", u32(0, 0)),
            box("stsc", u32(0, 0)),
            box("stsz", u32(0, 0, 0)),
            box("stco", u32(0, 0))
          )
        )
      )
    ),
    box("mvex", box("trex", u32(0, 1, 1, 0, 0, 0)))
  )
)

/** ISO/IEC 23001-18 6.1: an event at its enclosing sample's own time. */
const emibOf = (tag: Id3Tag) => box("emib", u32(0, 0), u64(0), u32(0, 0), ascii(`${ID3_SCHEME}\0\0`), tag.data)

/**
 * Timed ID3 tags as one segment, numbered `sequence`, of the `ID3_TRACK_INIT` event message track — `emeb` until the
 * first tag, then each tag an `emib` sample lasting until the next — spanning `seconds` from `start`, and past the last
 * tag, on a 90 kHz timeline, so `trackedEventsIn` reads each at its own time.
 */
export const id3TrackOf = (tags: ReadonlyArray<Id3Tag>, start: number, seconds: number, sequence: number) => {
  const ticksOf = (time: number) => Math.round(time * TICKS_PER_SECOND)
  const sorted = [...tags].sort((a, b) => a.time - b.time)
  const opens = Math.min(ticksOf(start), ...sorted.map(({ time }) => ticksOf(time)))
  const end = Math.max(ticksOf(start + seconds), ...sorted.map(({ time }) => ticksOf(time) + 1))
  const samples: Array<{ at: number; bytes: Uint8Array }> = []
  if (sorted.length === 0 || ticksOf(sorted[0]!.time) > opens) samples.push({ at: opens, bytes: box("emeb") })
  for (const tag of sorted) {
    const at = ticksOf(tag.time)
    const last = samples.at(-1)
    if (last?.at === at) last.bytes = concat(last.bytes, emibOf(tag))
    else samples.push({ at, bytes: emibOf(tag) })
  }
  const moofOf = (offset: number) =>
    box(
      "moof",
      box("mfhd", u32(0, sequence)),
      box(
        "traf",
        box("tfhd", u32(0x20000, 1)),
        box("tfdt", u32(0x1000000), u64(opens)),
        box("trun", u32(0x301, samples.length, offset), ...samples.map(({ at, bytes }, index) => u32((samples[index + 1]?.at ?? end) - at, bytes.length)))
      )
    )
  return { init: ID3_TRACK_INIT, segment: concat(moofOf(moofOf(0).length + 8), box("mdat", ...samples.map(({ bytes }) => bytes))) }
}
