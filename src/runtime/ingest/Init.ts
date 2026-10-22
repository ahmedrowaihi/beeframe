import { ALL_FORMATS, BufferSource, getInitSegmentTimescales, Input, type InputVideoTrack, parseHevcVpsExtension, parseVexuBox } from "mediabunny"
import { utf8Of } from "beeframe/base/Bytes"
import { codecsOf, TTML_CODECS } from "beeframe/http/MediaType"
import { boxesAt, brandsOf, childrenOf } from "beeframe/scte35/Emsg"
import { isInterlacedRecord, recordVpsOf } from "beeframe/ts/Elementary"
import { type Described, UNDESCRIBED } from "./Window.ts"

/** `read` over `bytes` opened as any format mediabunny reads, the input and its source let go of after. */
export const readInput = async <A>(bytes: Uint8Array, read: (input: Input) => Promise<A>): Promise<A> => {
  const source = new BufferSource(bytes)
  const ref = source.ref()
  const input = new Input({ source, formats: ALL_FORMATS })
  try {
    return await read(input)
  } finally {
    input.dispose()
    ref.free()
  }
}

const pictureOf = async (video: InputVideoTrack) => {
  const { matrix, primaries, transfer } = await video.getColorSpace()
  const config = await video.getDecoderConfig()
  const codec = await video.getCodec()
  const vps = config?.multiview !== undefined && config.multiview.layerConfiguration.length > 0 && config.description instanceof Uint8Array ? recordVpsOf(config.description) : undefined
  const layers = vps === undefined ? null : parseHevcVpsExtension(vps)
  const views = layers?.isMultiview ? layers.numViews : null
  const viewExtension = views === null ? undefined : config?.multiview?.viewExtension
  return {
    colour: matrix && primaries && transfer ? { matrix, primaries, transfer } : null,
    dolbyVision: config?.dolbyVision ?? null,
    views,
    projection: viewExtension === undefined ? null : parseVexuBox(viewExtension)?.projection ?? null,
    interlaced: isInterlacedRecord(codec, config?.description)
  }
}

const languageOf = (code: string) => (code === "und" ? null : code)

/**
 * The `codecs` of a `stpp` track (ISO/IEC 14496-30 7.2): IMSC1 Text where the init states CMAF's `im1t` brand
 * (ISO/IEC 23000-19 A.4), EBU-TT-D where its XMLSubtitleSampleEntry's `namespace` or `schema_location` lists an EBU-TT
 * one (`urn:ebu:tt:`), plain `stpp` otherwise.
 */
const stppCodecsOf = (init: Uint8Array) => {
  if (childrenOf(init, "ftyp").some((ftyp) => brandsOf(ftyp).includes("im1t"))) return TTML_CODECS.imsc1
  const [entry] = boxesAt(init, "moov", "trak", "mdia", "minf", "stbl", "stsd").flatMap((stsd) => childrenOf(stsd.subarray(8), "stpp"))
  const [namespace = "", schemaLocation = ""] = entry === undefined ? [] : utf8Of(entry.subarray(8)).split("\0")
  return `${namespace} ${schemaLocation}`.includes("urn:ebu:tt:") ? TTML_CODECS["ebu-tt-d"] : "stpp"
}

/** A WebVTT (`wvtt`) or TTML (`stpp`) track in ISOBMFF (ISO/IEC 14496-30), the text a manifest offers; any other stays undescribed. */
const textOf = async (input: Input, init: Uint8Array): Promise<Described> => {
  const [text] = await input.getSubtitleTracks()
  if (text === undefined) return UNDESCRIBED
  const codec = await text.getCodec()
  if (codec !== "webvtt" && codec !== "ttml") return UNDESCRIBED
  return { ...UNDESCRIBED, kind: "text", codecs: codec === "webvtt" ? "wvtt" : stppCodecsOf(init), language: languageOf(await text.getLanguageCode()) }
}

const describedOf = async (input: Input, init: Uint8Array): Promise<Described> => {
  const video = await input.getPrimaryVideoTrack()
  const audio = video === null ? await input.getPrimaryAudioTrack() : null
  if (video === null && audio === null) return await textOf(input, init)
  const described = { ...UNDESCRIBED, codecs: codecsOf(await input.getMimeType()), language: languageOf(await (video ?? audio)!.getLanguageCode()) }
  if (video !== null) {
    return { ...described, kind: "video", width: await video.getCodedWidth(), height: await video.getCodedHeight(), ...(await pictureOf(video)) }
  }
  return { ...described, kind: "audio", channels: await audio!.getNumberOfChannels(), sampleRate: await audio!.getSampleRate() }
}

/** Timed-metadata tracks (`hdlr` `meta`: MediaLive's id3 `urim` and scte `evte`), which a media reader does not list. */
const metadataTracksIn = (init: Uint8Array): number =>
  boxesAt(init, "moov", "trak", "mdia", "hdlr").filter((hdlr) => utf8Of(hdlr.subarray(8, 12)) === "meta").length

/**
 * One pushed init, read once: the timescale of each track it states, whether a reader can read every one of them that
 * is not timed metadata, the encryption its media states, and, where `describe` asks, what its track carries.
 */
export const initFactsOf = async (init: Uint8Array, describe: boolean) => {
  const timescales = getInitSegmentTimescales(init)
  return await readInput(init, async (input) => {
    const media = (await input.getPrimaryVideoTrack()) ?? (await input.getPrimaryAudioTrack())
    return {
      timescales,
      readable: timescales.size > 0 && (await input.getTracks()).length === timescales.size - metadataTracksIn(init),
      encryption: media === null ? null : await media.getEncryptionInfo(),
      described: describe ? await describedOf(input, init) : undefined
    }
  })
}
