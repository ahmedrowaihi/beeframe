import { hexOf } from "beeframe/base/Bytes"
import { PTS_WRAP, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { decodeCue, ptsAdjustmentTo, SCTE35_SCHEMES } from "beeframe/scte35"
import { boxWalk } from "beeframe/scte35/Emsg"
import { type Clock, slept } from "beeframe/gen/Gen"
import { aligned, type PesPayload, pesReaderOf, readTables, tablesOf, unwrapped } from "beeframe/ts"
import { HlsInputFormat, ID3_EMSG_SCHEME, type Input, IsobmffInputFormat, MpegTsInputFormat, type MpegTsPrivateStream, readEmsgs, readMpegTsPrivateStreams, SCTE35_BINARY_SCHEME } from "mediabunny"
import type { AudioTrackSelection } from "./Encode.ts"
import type { TextCue } from "./Captions.ts"
import { type DvbDisplaySet, type DvbSubtitleSelection, followedBy, serviceDecoderOf, selectedServiceOf } from "./DvbSubtitles.ts"
import { type Cea708Service, type EmbeddedChannel, isEmbedded } from "./LiveText.ts"
import { sectionScannerOf } from "./Splices.ts"
import type { HeardPes, Passed } from "./LiveOutputs.ts"
import type { St2110Input } from "./St2110.ts"
import { teletextReaderOf } from "./Teletext.ts"

/** Bytes of an MPEG-TS input kept from the reads before, and scanned for SCTE-35, teletext and DVB subtitles with every byte the next read adds: enough to hold the PAT and PMT a section's or a page's PID is found by, which an encoder repeats every 100 ms. */
export const TS_SCAN_BYTES = 256 * 1024

/** An `emsg` carrying a SCTE-35 section is a few hundred bytes. */
export const EMSG_BYTES = 64 * 1024

/** An input whose teletext the channel does not carry. */
export const NO_TELETEXT = null

/** An input whose teletext the channel pushes no text track of. */
export const NO_TEXT_TRACK = null

/** An input whose DVB subtitles the channel does not burn in. */
export const NO_DVB_SUBTITLES = null

/** Seconds of an input's own timeline it plays from `start` up to `end`, as MediaLive's input clipping of a file input. */
export interface InputClip {
  readonly start: number
  readonly end: number
}

export interface LiveInput {
  /** What a scheduled `switch` names it by. */
  readonly name: string
  /** Left out, the whole input; opened again, as on a loop, it plays the clip again. */
  readonly clip?: InputClip
  /**
   * The teletext subtitle page (`888`, say) of an MPEG-TS input carried as pop-on CEA-608 CC1 on every AVC and HEVC
   * rung, or `NO_TELETEXT`. An input whose frames carry captions in their SEI keeps those, and its teletext is not carried.
   */
  readonly teletextPage: number | typeof NO_TELETEXT
  /**
   * The teletext subtitle page of an MPEG-TS input pushed as WebVTT text track `t0` in the language its teletext_descriptor
   * states, `EMBEDDED_CC1` (or `"CC2"` to `"CC4"`) for that CEA-608 channel its video carries, a `Cea708Service` for that CEA-708 service (language `und`), or `NO_TEXT_TRACK`; a channel none of
   * whose inputs names one pushes no text track.
   */
  readonly textTrackPage: number | EmbeddedChannel | Cea708Service | typeof NO_TEXT_TRACK
  /** The audio track each audio rendition that selects none is made from while this input is on air: `PRIMARY_AUDIO`, or by index, PID or language. */
  readonly audioTrack: AudioTrackSelection
  /** The DVB subtitle service of an MPEG-TS input burned into the rungs that state `burnInDvbSubtitles`, or `NO_DVB_SUBTITLES`. */
  readonly dvbSubtitles: DvbSubtitleSelection | typeof NO_DVB_SUBTITLES
  /**
   * Opens the input as a live mediabunny `Input`, whose packets arrive as its feed does; called again once it ends.
   * An HLS `Input` (a `UrlSource` read with the fork's `HLS` format, as MediaLive's HLS pull input) arrives a segment at a
   * time, so its pictures are played out at their own pace on the clock, `hlsBufferSeconds` behind.
   * `signal` aborts when the channel stops: an open still pending then is abandoned, and the `Input` it later gives is disposed.
   * `urlPath` is the last a scheduled `switch` to it stated, as MediaLive's dynamic input fills its `$urlPath$`, or
   * `undefined` before any has. An `St2110Input` is MediaLive's SMPTE 2110 input: ST 2110-20 pictures and no sound.
   */
  readonly open: (signal: AbortSignal, urlPath: string | undefined) => Promise<Input | St2110Input>
}

/** A splice an input carried: its section, verbatim, and its splice time in seconds on that input's own timeline. */
interface HeardCue {
  readonly section: Uint8Array
  readonly time: number
  readonly ptsAdjustment: number
}

/**
 * What an input's bytes carried beside its pictures and sound, on its own timeline: its splices, its teletext page's
 * cues and its text track's, the DVB display sets of its selected service, the PES it passes through and the streams
 * they ride, and the PID of its first timed ID3 stream (`codecOf`'s `id3`) and each tag heard on it. @internal
 */
export interface InputScan {
  cues: Array<HeardCue>
  subtitles: ReadonlyArray<TextCue>
  texts: ReadonlyArray<TextCue>
  displays: ReadonlyArray<DvbDisplaySet>
  pes: Array<HeardPes>
  passing: Record<Passed, MpegTsPrivateStream | undefined>
  id3Pid: number | undefined
  id3: Array<PesPayload>
}

/** @internal */
export interface Listening {
  readonly passes: Record<Passed, boolean>
  readonly tsScanBytes: number
  readonly emsgBytes: number
  readonly onLanguage: (language: string) => void
  readonly onError: (error: Error) => void
}

/**
 * `input`'s bytes as `source` reads them, scanned into `scan()`: an MPEG-TS input's SCTE-35 sections, teletext, DVB
 * subtitles, passed-through PES and timed ID3 through a window of `tsScanBytes`; a fragmented MP4 input's `emsg`s of
 * SCTE-35 and ID3; an HLS input's in-band events. A section heard twice is kept once. Returns what stops listening.
 * @internal
 */
export const listenerOf = (input: LiveInput, source: Input, scan: () => InputScan, listening: Listening) => {
  const { dvbSubtitles, teletextPage, textTrackPage } = input
  const { emsgBytes, onError, onLanguage, passes, tsScanBytes } = listening
  let service: ReturnType<typeof serviceDecoderOf>
  let languaged = false
  const captioned = teletextPage === NO_TELETEXT ? undefined : teletextReaderOf(teletextPage)
  const texted = textTrackPage === NO_TEXT_TRACK || isEmbedded(textTrackPage) ? undefined : teletextReaderOf(textTrackPage)
  const pes = pesReaderOf()
  const discover = (scanned: Uint8Array) => {
    const heard = scan()
    const unfound = [
      captioned?.pid() === undefined && captioned !== undefined,
      texted?.pid() === undefined && texted !== undefined,
      service === undefined && dvbSubtitles !== NO_DVB_SUBTITLES,
      heard.passing.teletext === undefined && passes.teletext,
      heard.passing.dvbSubtitles === undefined && passes.dvbSubtitles && dvbSubtitles !== NO_DVB_SUBTITLES,
      heard.id3Pid === undefined
    ]
    if (!unfound.includes(true)) return
    const streams = readMpegTsPrivateStreams(scanned)
    captioned?.listen(streams)
    texted?.listen(streams)
    if (service === undefined && dvbSubtitles !== NO_DVB_SUBTITLES) service = serviceDecoderOf(streams, dvbSubtitles)
    if (heard.passing.teletext === undefined && passes.teletext) heard.passing.teletext = streams.find(({ teletext }) => teletext !== undefined && teletext.length > 0)
    if (heard.passing.dvbSubtitles === undefined && passes.dvbSubtitles && dvbSubtitles !== NO_DVB_SUBTITLES) heard.passing.dvbSubtitles = selectedServiceOf(streams, dvbSubtitles)?.stream
    if (heard.id3Pid === undefined) {
      const tables = tablesOf()
      readTables(tables, aligned(new Uint8Array(0), scanned).packets)
      heard.id3Pid = [...tables.programs.values()].flatMap(({ streams: listed }) => listed).find(({ codec }) => codec === "id3")?.pid
    }
  }
  const heardPes = (bytes: Uint8Array) => {
    const heard = scan()
    const pids = new Set([captioned?.pid(), texted?.pid(), service?.pid, heard.passing.teletext?.pid, heard.passing.dvbSubtitles?.pid, heard.id3Pid])
    const fresh = pes(bytes, (pid) => pids.has(pid)).map((payload) => ({ ...payload, time: unwrapped(payload.time) }))
    if (fresh.length === 0) return
    const on = (pid: number | undefined) => fresh.filter((payload) => payload.pid === pid)
    if (captioned !== undefined) heard.subtitles = captioned.cuesOf(on(captioned.pid()), heard.subtitles)
    if (texted !== undefined) heard.texts = texted.cuesOf(on(texted.pid()), heard.texts)
    const language = texted?.language()
    if (!languaged && language !== undefined) {
      languaged = true
      onLanguage(language)
    }
    if (service !== undefined) for (const payload of on(service.pid)) heard.displays = followedBy(heard.displays, service.decode(payload))
    for (const kind of ["teletext", "dvbSubtitles"] as const) heard.pes.push(...on(heard.passing[kind]?.pid).map(({ data, time }) => ({ kind, data, time })))
    heard.id3.push(...on(heard.id3Pid))
  }
  const seen = new Set<string>()
  const hear = (section: Uint8Array, time: number, ptsAdjustment: number) => {
    const key = hexOf(section)
    if (seen.has(key)) return
    seen.add(key)
    scan().cues.push({ section, time, ptsAdjustment })
  }
  const walk = boxWalk((type) => type === "emsg", emsgBytes)
  const emsgsIn = (bytes: Uint8Array) => {
    const walked = walk.push(bytes)
    if (!("refused" in walked)) return walked.boxes.flatMap(({ bytes: box }) => readEmsgs(box))
    if (walked.refused.reason === "undersize") throw new Error("A box states a size smaller than its own header: the input's events are no longer read.")
    throw new Error(`An emsg states ${walked.refused.size} bytes, past the ${emsgBytes} it may: the input's events are no longer read.`)
  }
  const scanSections = sectionScannerOf(tsScanBytes)
  let upto = 0
  let reading = Promise.resolve()
  const queued = (work: () => Promise<void>) => {
    reading = reading.then(work).catch(onError)
  }
  const unheardEvents = source.on("inbandEvent", ({ data, scheme, timestamp }) => queued(async () => {
    if (!((await source.getFormat()) instanceof HlsInputFormat)) return
    if (scheme === ID3_EMSG_SCHEME && timestamp !== null) scan().id3.push({ data, time: timestamp })
    const decoded = scheme === SCTE35_BINARY_SCHEME ? decodeCue(data) : null
    if (decoded === null) return
    const { ptsAdjustment, ptsTime } = decoded
    if (timestamp !== null) return hear(data, timestamp, ptsTime === null ? ptsAdjustment : ptsAdjustmentTo(ptsTime, timestamp))
    if (ptsTime !== null) hear(data, unwrapped(((ptsTime + ptsAdjustment) % PTS_WRAP) / TICKS_PER_SECOND), ptsAdjustment)
  }))
  const unheardReads = source.source.on("read", ({ end, start }) => {
    if (start !== upto) return
    upto = end
    queued(async () => {
      const [bytes, kind] = await Promise.all([source.source.readRange(start, end), source.getFormat()])
      if (bytes === null) return
      if (kind instanceof MpegTsInputFormat) {
        const { scanned, sections } = scanSections(bytes)
        scan().cues.push(...sections)
        discover(scanned)
        heardPes(bytes)
      } else if (kind instanceof IsobmffInputFormat) {
        for (const { messageData, presentationTime, schemeIdUri, timescale } of emsgsIn(bytes)) {
          if (presentationTime === undefined) continue
          if (schemeIdUri === ID3_EMSG_SCHEME) scan().id3.push({ data: messageData, time: presentationTime / timescale })
          const decoded = schemeIdUri === SCTE35_SCHEMES.inband ? decodeCue(messageData) : null
          if (decoded !== null) hear(messageData, presentationTime / timescale, decoded.ptsAdjustment)
        }
      }
    })
  })
  return () => {
    unheardEvents()
    unheardReads()
  }
}

/**
 * An HLS input's pictures played out on `clock` at their own pace, `bufferSeconds` behind the first; one more than
 * `lossSeconds` late, or that much past the buffer early, opens the pace again that far behind it. @internal
 */
export const pacerOf = (clock: Clock, bufferSeconds: number, lossSeconds: number, signal: AbortSignal) => {
  let paced = { wall: -Infinity, media: 0 }
  const dueOf = (timestamp: number) => paced.wall + (timestamp - paced.media) * 1000
  return async (timestamp: number) => {
    const early = dueOf(timestamp) - clock.now()
    if (early < -lossSeconds * 1000 || early > (bufferSeconds + lossSeconds) * 1000) paced = { wall: clock.now() + bufferSeconds * 1000, media: timestamp }
    await slept(clock, Math.max(0, dueOf(timestamp) - clock.now()), signal)
  }
}
