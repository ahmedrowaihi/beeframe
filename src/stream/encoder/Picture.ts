import { base64Of, hexOf } from "beeframe/base/Bytes"
import { AvFrameVideoSampleResource } from "@mediabunny/server"
import { ALL_FORMATS, buildDolbyVisionProfile81Rpu, canEncodeVideo, type DolbyVisionLevel1, type DolbyVisionRpuOptions, type ClosedCaptionBytePair, Input, Source, VideoSampleSink, type DoviConfig, extractVideoBitDepth, type HdrStaticMetadata, type InputVideoTrack, VideoSample, VideoSampleSource, type VideoTrackMetadata, type VideoTransformOptions, type WideVideoColorSpaceInit } from "mediabunny"
import { mkdtempDisposable, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { crc32, deflateSync } from "node:zlib"
import { Decoder, Demuxer, FilterAPI, type Frame } from "node-av"
import type { RungStatMux } from "./Multiplex.ts"
import { type Caption, framesOfTimecode, textOf } from "./Captions.ts"
import { ERASED_PAIRS, popOnPairsOf, type Word } from "./Cea608.ts"
import { cea708CommandsOf, dtvccPairsOf } from "./Cea708.ts"
import type { DvbDisplaySet, DvbText } from "./DvbSubtitles.ts"
import { CODECS, type EncoderPass, encodingOf, type HardwareAcceleration, rungSizeOf, type Threading } from "./Coding.ts"
import { avFrameOf } from "./Conversions.ts"
import { DOLBY_VISION_L1_SUBSAMPLING, SDR_REFERENCE_WHITE_NITS } from "./Encode.ts"
import type { BurnIn, BurnInPosition, ColorCorrector, ColorSpaceConversion, DolbyVision, EmbeddedCaptions, FrameRateConversion, ImageOverlay, InputFilter, MotionOverlay, NoiseReducer, Rectangle, TimecodeBurnIn, ToneMapper, VideoRung } from "./Encode.ts"
import type { DvbBurnIn } from "./Live.ts"

/** @internal */
export interface Stage {
  readonly add: (sample: VideoSample) => Promise<ReadonlyArray<VideoSample>>
  readonly flush: () => Promise<ReadonlyArray<VideoSample>>
  readonly close: () => void
}

/** FFmpeg's filtergraph escaping of an option's value, at both levels: the option's (`\ ' :`), then the graph's (`\ ' [ ] , ;`). */
const escaped = (value: string) => value.replace(/[\\':]/g, "\\$&").replace(/[\\'[\],;]/g, "\\$&")

type Timing = Pick<VideoSample, "timestamp" | "duration" | "closedCaptions" | "dolbyVisionRpu" | "hdr10Plus">

/**
 * A filtergraph over frames, in microseconds of their timestamps, opened on the first frame `describe` gives one for and
 * reopened, the open one drained first, when a frame's size, pixel format or transfer or its description changes, so an
 * input that changes on a failover gets a graph of its own; a frame `describe` gives none for passes as it is. A filter
 * such as `bwdif` answers a frame once it has seen the next, so each frame's timing, captions and RPU wait in order for its
 * picture. The samples it is handed stay the caller's. A graph that changes the frame rate to `retimed` times each picture
 * by its own timestamp instead, carrying the captions of the frames at or before it and no dynamic metadata; a frame
 * whose picture `remaps` carries none either. A graph that counts frames, as `decimate` does, is told the `inputRate`.
 */
const stageOf = (describe: (sample: VideoSample) => string | undefined, { inputRate, remaps, retimed }: { readonly retimed?: number; readonly inputRate?: number; readonly remaps?: (sample: VideoSample) => boolean } = {}): Stage => {
  let closed = false
  let open: { readonly key: string; readonly filter: FilterAPI; readonly timings: Array<Timing> } | undefined
  const timingOf = (picture: Frame, timings: Array<Timing>): Timing => {
    if (retimed === undefined) return timings.shift()!
    const timestamp = (Number(picture.pts) * picture.timeBase.num) / picture.timeBase.den
    const captions = []
    while (timings.length > 0 && timings[0]!.timestamp <= timestamp + 1e-6) captions.push(...(timings.shift()!.closedCaptions ?? []))
    return { timestamp, duration: 1 / retimed, closedCaptions: captions.length === 0 ? null : captions, dolbyVisionRpu: null, hdr10Plus: null }
  }
  const picturesOf = (frames: ReadonlyArray<Frame>, timings: Array<Timing>) =>
    frames.map((picture) => new VideoSample(new AvFrameVideoSampleResource(picture), timingOf(picture, timings)))
  const flush = async () => {
    if (open === undefined) return []
    const { filter, timings } = open
    open = undefined
    try {
      return picturesOf(await filter.processAll(null), timings)
    } finally {
      filter.close()
    }
  }
  return {
    flush,
    close: () => {
      closed = true
      const graph = open
      open = undefined
      graph?.filter.close()
    },
    add: async (sample) => {
      if (closed) return [sample]
      const description = describe(sample)
      if (description === undefined) return [...(await flush()), sample]
      const key = [description, sample.codedWidth, sample.codedHeight, sample.format, sample.colorSpace.transfer].join("|")
      const drained = key === open?.key ? [] : await flush()
      open ??= { key, filter: FilterAPI.create(description, inputRate === undefined ? {} : { framerate: { num: Math.round(inputRate * 1001), den: 1001 } }), timings: [] }
      using frame = await avFrameOf(sample)
      const dynamic = remaps?.(sample) === true ? { dolbyVisionRpu: null, hdr10Plus: null } : { dolbyVisionRpu: sample.dolbyVisionRpu, hdr10Plus: sample.hdr10Plus }
      open.timings.push({ timestamp: sample.timestamp, duration: sample.duration, closedCaptions: sample.closedCaptions, ...dynamic })
      return [...drained, ...picturesOf(await open.filter.processAll(frame), open.timings)]
    }
  }
}

/** `transform` with `post` as its `process`, and `drain`, which adds what `post` holds once the input ends, as it is. */
const stagedTransformOf = (transform: VideoTransformOptions, post: Stage | undefined) => {
  let finished = false
  const staged = { ...transform }
  if (post !== undefined) staged.process = (sample) => (finished ? [sample] : post.add(sample))
  return {
    transform: staged,
    drain: async (source: VideoSampleSource) => {
      const held = (await post?.flush()) ?? []
      finished = true
      for (const sample of held) {
        using drained = sample
        await source.add(drained)
      }
    },
    close: () => post?.close()
  }
}

/** `second` over each picture `first` gives, closing those of `first`'s that `second` replaced. */
const chained = (first: Stage, second: Stage): Stage => {
  const through = async (pictures: ReadonlyArray<VideoSample>, given: VideoSample | undefined) => {
    const out: Array<VideoSample> = []
    for (const picture of pictures) {
      const next = await second.add(picture)
      if (picture !== given && !next.includes(picture)) picture.close()
      out.push(...next)
    }
    return out
  }
  return {
    add: async (sample) => through(await first.add(sample), sample),
    flush: async () => [...(await through(await first.flush(), undefined)), ...(await second.flush())],
    close: () => {
      first.close()
      second.close()
    }
  }
}

/** A PNG drawn over a frame at `x`, `y`, scaled to `width` by `height` (FFmpeg `scale` expressions), its alpha times `opacity`, then the `drawtext` filters over it. */
interface Drawn {
  readonly png: Uint8Array
  readonly x: number
  readonly y: number
  readonly width: string
  readonly height: string
  readonly opacity: number
  readonly texts: ReadonlyArray<string>
}

/** The DVB subtitles a rung burns in: those showing at each time, `at`, its character-coded objects drawn in `font`. @internal */
export interface DvbBurn {
  readonly font: DvbBurnIn
  readonly at: (time: number) => ReadonlyArray<DvbDisplaySet>
}

/** Each drawing over the scaled picture, its PNG read by `movie` from a `data:` URL. */
const overlayGraphOf = (drawings: ReadonlyArray<Drawn>) => {
  const steps = ["[in]null[p0]"]
  for (const [at, drawn] of drawings.entries()) {
    steps.push(
      `movie=filename=${escaped(`data:image/png;base64,${base64Of(drawn.png)}`)},format=rgba,scale=w=${drawn.width}:h=${drawn.height},colorchannelmixer=aa=${drawn.opacity}[o${at}]`,
      `[p${at}][o${at}]${[`overlay=x=${drawn.x}:y=${drawn.y}`, ...drawn.texts].join(",")}[p${at + 1}]`
    )
  }
  return `${steps.join(";")};[p${drawings.length}]null`
}

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const chunkOf = (type: string, data: Uint8Array) => {
  const typed = Buffer.concat([Buffer.from(type, "latin1"), data])
  const chunk = Buffer.alloc(typed.length + 8)
  chunk.writeUInt32BE(data.length, 0)
  chunk.set(typed, 4)
  chunk.writeUInt32BE(crc32(typed), typed.length + 4)
  return chunk
}

/** An 8-bit RGBA PNG of a display set's bitmap, every row unfiltered. */
const pngOfSet = ({ bitmap, height, width }: Pick<DvbDisplaySet, "bitmap" | "height" | "width">) => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 6, 0, 0, 0], 8)
  const rows = Buffer.alloc((width * 4 + 1) * height)
  for (let row = 0; row < height; row++) rows.set(bitmap.subarray(row * width * 4, (row + 1) * width * 4), row * (width * 4 + 1) + 1)
  return Buffer.concat([PNG_SIGNATURE, chunkOf("IHDR", header), chunkOf("IDAT", deflateSync(rows)), chunkOf("IEND", new Uint8Array(0))])
}

const pngs = new WeakMap<DvbDisplaySet, Uint8Array>()

const colourOf = (rgba: ReadonlyArray<number>) => `0x${hexOf(Uint8Array.from(rgba))}`

/** `drawtext` writing a character-coded object's text at its place, in its colours, `size` pixels high. */
const dvbTextGraphOf = (font: DvbBurnIn, { background, colour, text }: DvbText, x: number, y: number, size: number) =>
  [
    `drawtext=fontfile=${escaped(font.fontFile)}`,
    `text=${escaped(text)}`,
    "expansion=none",
    `fontsize=${size}`,
    `fontcolor=${colourOf(colour)}`,
    ...(background[3] === 0 ? [] : ["box=1", `boxcolor=${colourOf(background)}`]),
    `x=${x}`,
    `y=${y}`
  ].join(":")

/** A display set scaled from its display to a `width` by `height` picture, its PNG written once, its texts in `font`. */
const subtitleDrawnOf = (set: DvbDisplaySet, font: DvbBurnIn, width: number, height: number): Drawn => {
  const [across, down] = [width / set.displayWidth, height / set.displayHeight]
  const png = pngs.get(set) ?? pngOfSet(set)
  pngs.set(set, png)
  const texts = set.texts.map((text) => dvbTextGraphOf(font, text, Math.round(text.x * across), Math.round(text.y * down), Math.max(1, Math.round(font.fontSize * down))))
  return { png, x: Math.round(set.x * across), y: Math.round(set.y * down), width: `${Math.max(1, Math.round(set.width * across))}`, height: `${Math.max(1, Math.round(set.height * down))}`, opacity: 1, texts }
}

/** An overlay's opacity at `at`: its own, ramped up over its `fadeIn` from its start and down over its `fadeOut` to its end. */
const fadedOf = ({ end, fadeIn, fadeOut, opacity, start }: Pick<ImageOverlay, "start" | "end" | "opacity" | "fadeIn" | "fadeOut">, at: number) => {
  const rising = fadeIn === undefined || fadeIn <= 0 ? 1 : (at - start) / fadeIn
  const falling = fadeOut === undefined || fadeOut <= 0 ? 1 : (end - at) / fadeOut
  return Math.round(opacity * Math.max(0, Math.min(1, rising, falling)) * 1000) / 1000
}

/** A motion overlay's frames, each a PNG from when it shows on the overlay's own timeline. @internal */
export interface MotionFrames {
  readonly overlay: MotionOverlay
  readonly frames: ReadonlyArray<{ readonly time: number; readonly png: Uint8Array }>
  readonly length: number
}

/** The frame of `motion` showing at `at` of the output timeline: from its start, looped or held at its last, until its end. */
const motionFrameAt = ({ frames, length, overlay }: MotionFrames, at: number) => {
  if (at < overlay.start || at > overlay.end || frames.length === 0) return undefined
  const into = overlay.playback === "loop" ? (at - overlay.start) % length : at - overlay.start
  if (overlay.playback === "once" && into >= length) return undefined
  return frames.findLast(({ time }) => time <= into + 1e-6) ?? frames[0]!
}

/**
 * The overlays, motion overlays' frames and subtitles showing at each frame's time drawn over it, chosen per frame since
 * a graph's `t` counts from its own first frame. The graph is reopened whenever what shows changes, so a subtitle that
 * arrives while the rung runs is drawn from the first frame it falls on, scaled from its display to the frame, and a
 * fading or moving overlay is drawn anew on each frame it changes on.
 */
const overlaidOf = (overlays: ReadonlyArray<ImageOverlay>, motions: ReadonlyArray<MotionFrames>, subtitlesAt: (at: number, width: number, height: number) => ReadonlyArray<Drawn>, base: number) =>
  stageOf((sample) => {
    const at = sample.timestamp + base
    const moving = motions.flatMap((motion) => {
      const frame = motionFrameAt(motion, at)
      const { overlay } = motion
      return frame === undefined ? [] : [{ png: frame.png, x: overlay.x, y: overlay.y, width: `iw*${overlay.scale}`, height: `ih*${overlay.scale}`, opacity: fadedOf(overlay, at), texts: [] }]
    })
    const showing = [
      ...overlays.filter(({ end, start }) => at >= start && at <= end).map((overlay) => ({ png: overlay.png, x: overlay.x, y: overlay.y, width: `iw*${overlay.scale}`, height: `ih*${overlay.scale}`, opacity: fadedOf(overlay, at), texts: [] })),
      ...moving,
      ...subtitlesAt(at, sample.codedWidth, sample.codedHeight)
    ]
    return showing.length === 0 ? undefined : overlayGraphOf(showing)
  })

const overlayStageOf = (rendition: VideoRung, motions: ReadonlyArray<MotionFrames>, base: number, dvb: DvbBurn | undefined) => {
  const overlays = rendition.overlays ?? []
  if (dvb !== undefined) return overlaidOf(overlays, motions, (at, width, height) => dvb.at(at).map((set) => subtitleDrawnOf(set, dvb.font, width, height)), base)
  return rendition.overlays === undefined && motions.length === 0 ? undefined : overlaidOf(overlays, motions, () => [], base)
}

/** Each frame of a motion overlay's animation as a PNG at its time from the animation's first frame. */
const motionFramesOf = async (overlay: MotionOverlay): Promise<MotionFrames> => {
  const { animation } = overlay
  if (!(animation instanceof Source)) {
    const frames = animation.pngs.map((png, at) => ({ time: at / animation.frameRate, png }))
    return { overlay, frames, length: animation.pngs.length / animation.frameRate }
  }
  using input = new Input({ source: animation, formats: ALL_FORMATS })
  const track = await input.getPrimaryVideoTrack()
  if (track === null) throw new Error("a motion overlay's animation has no video")
  const first = await track.getFirstTimestamp()
  const frames: Array<{ readonly time: number; readonly png: Uint8Array }> = []
  let length = 0
  for await (const sample of new VideoSampleSink(track).samples()) {
    using held = sample
    using frame = await avFrameOf(held)
    using filter = FilterAPI.create("format=rgba", {})
    const [converted] = [...(await filter.processAll(frame)), ...(await filter.processAll(null))]
    using picture = converted!
    const [width, height, stride, plane] = [picture.width, picture.height, picture.linesize[0]!, picture.data![0]!]
    const bitmap = new Uint8Array(width * height * 4)
    for (let row = 0; row < height; row++) bitmap.set(plane.subarray(row * stride, row * stride + width * 4), row * width * 4)
    frames.push({ time: held.timestamp - first, png: pngOfSet({ bitmap, width, height }) })
    length = held.timestamp + held.duration - first
  }
  return { overlay, frames, length }
}

/** `drawtext` writing `text` as `burnIn.style` draws it, centre aligned. */
const captionGraphOf = ({ fontFile, fontSize, style }: BurnIn, text: string) =>
  [
    `drawtext=fontfile=${escaped(fontFile)}`,
    `text=${escaped(text)}`,
    "expansion=none",
    `fontsize=${fontSize}`,
    `fontcolor=${style.fontColor}@${style.fontOpacity}`,
    "text_align=C",
    ...(style.backgroundOpacity > 0 ? ["box=1", `boxcolor=${style.backgroundColor}@${style.backgroundOpacity}`, `boxborderw=${Math.ceil(fontSize / 4)}`] : []),
    ...(style.outlineSize > 0 ? [`borderw=${style.outlineSize}`, `bordercolor=${style.outlineColor}`] : []),
    ...(style.shadowOpacity > 0 ? [`shadowcolor=${style.shadowColor}@${style.shadowOpacity}`, `shadowx=${style.shadowX}`, `shadowy=${style.shadowY}`] : []),
    ...placedOf(style.position, fontSize)
  ].join(":")

/** The captions showing at each frame's time drawn into it, one `drawtext` graph open for the text on screen. */
const burnerOf = (burnIn: BurnIn, base: number) =>
  stageOf((sample) => {
    const ms = (sample.timestamp + base) * 1000
    const text = burnIn.captions.filter(({ end, start }) => ms >= start && ms < end).map(textOf).join("\n")
    return text === "" ? undefined : captionGraphOf(burnIn, text)
  })

/** The most cc_data pairs one frame's SEI carries, cc_count's 5 bits. */
const CC_COUNT_MAX = 31

/**
 * Sidecar captions written into each frame's SEI as pop-on CC1, from the first frame at or past each caption's start to
 * the first past its end, and with `cea708` the same caption on CEA-708 service 1 after it, a load spread over the frames
 * after it when it holds more than `CC_COUNT_MAX` pairs. Each frame
 * it writes on is a copy, its pairs replacing any the source carried, so the pictures a look shares with other rungs keep
 * their own.
 */
const captionerOf = ({ captions, cea708 }: EmbeddedCaptions, base: number): Stage => {
  const loading: Array<ClosedCaptionBytePair> = []
  let showing: Caption | undefined
  let sequence = 0
  const load = (pairs: ReadonlyArray<Word>, lines: ReadonlyArray<string>) => {
    loading.push(...pairs.map(([byte0, byte1]): ClosedCaptionBytePair => ({ type: 0, byte0, byte1 })))
    if (!cea708) return
    const packets = dtvccPairsOf(cea708CommandsOf(lines), sequence)
    sequence += packets.filter(({ type }) => type === 3).length
    loading.push(...packets)
  }
  return {
    add: async (sample) => {
      const ms = (sample.timestamp + base) * 1000
      const due = captions.findLast(({ end, start }) => start <= ms && end > ms)
      if (due !== undefined && due !== showing) load(popOnPairsOf(textOf(due).split("\n")), textOf(due).split("\n"))
      else if (due === undefined && showing !== undefined) load(ERASED_PAIRS, [])
      showing = due
      if (loading.length === 0 && sample.closedCaptions === null) return [sample]
      const copy = sample.clone()
      copy.setClosedCaptions(loading.splice(0, CC_COUNT_MAX))
      return [copy]
    },
    flush: async () => [],
    close: () => {}
  }
}

const DENOISERS = {
  hqdn3d: (strength) => `hqdn3d=luma_spatial=${strength}`,
  nlmeans: (strength) => `nlmeans=s=${strength}`,
  bilateral: (strength) => `bilateral=sigmaS=${strength}`,
  mean: (strength) => `avgblur=sizeX=${strength}`,
  gaussian: (strength) => `gblur=sigma=${strength}`,
  lanczos: (strength, width, height) => `scale=w=trunc(iw/${1 + strength}/2)*2:h=trunc(ih/${1 + strength}/2)*2:flags=lanczos,scale=w=${width}:h=${height}:flags=lanczos`,
  sharpen: (strength) => `unsharp=luma_amount=${strength}`,
  conserve: (strength) => Array.from({ length: Math.max(1, Math.round(strength)) }, () => "removegrain=m0=1:m1=1:m2=1").join(","),
  temporal: (strength) => `hqdn3d=luma_spatial=0:chroma_spatial=0:luma_tmp=${strength}:chroma_tmp=${strength}`
} satisfies Record<NoiseReducer["filter"], (strength: number, width: number, height: number) => string>

const denoiserOf = ({ filter, strength }: NoiseReducer, width: number, height: number) => stageOf(() => DENOISERS[filter](strength, width, height))

const frameRateStageOf = (conversion: FrameRateConversion, frameRate: number) =>
  stageOf(() => (conversion === "interpolate" ? `framerate=fps=${frameRate}` : `minterpolate=fps=${frameRate}:mi_mode=mci`), { retimed: frameRate })

/** The frame rate hard telecine's 2:3 pulldown turns a source of `frameRate` into: five frames of fields for every four. */
const telecinedRateOf = (frameRate: number) => (frameRate * 5) / 4

const CHROMA_LOCATIONS = { "force-center": "center", "force-top-left": "topleft" } as const

const [LEFT, CENTER, RIGHT] = ["m", "(w-text_w)/2", "w-text_w-m"]
const [TOP, MIDDLE, BOTTOM] = ["m", "(h-text_h)/2", "h-text_h-m"]

const PLACES = {
  "top-left": [LEFT, TOP],
  "top-center": [CENTER, TOP],
  "top-right": [RIGHT, TOP],
  "middle-left": [LEFT, MIDDLE],
  "middle-center": [CENTER, MIDDLE],
  "middle-right": [RIGHT, MIDDLE],
  "bottom-left": [LEFT, BOTTOM],
  "bottom-center": [CENTER, BOTTOM],
  "bottom-right": [RIGHT, BOTTOM]
} satisfies Record<BurnInPosition, readonly [string, string]>

const placedOf = (position: BurnInPosition, margin: number) => {
  const [x, y] = PLACES[position]
  return [`x=${x.replace("m", String(margin))}`, `y=${y.replace("m", String(margin))}`]
}

const timecodeGraphOf = (burnIn: TimecodeBurnIn, base: number, start: number) => {
  const nominal = Math.round(burnIn.frameRate)
  const elapsed = `(floor((t+${base})*${burnIn.frameRate}+0.5)+${start})`
  const drop = burnIn.start.includes(";") ? Math.round(burnIn.frameRate / 15) : 0
  const [perMinute, perTen] = [nominal * 60 - drop, nominal * 600 - drop * 9]
  const into = `mod(${elapsed},${perTen})`
  const frame = drop === 0 ? elapsed : `(${elapsed}+${drop * 9}*floor(${elapsed}/${perTen})+if(gt(${into},${drop}),${drop}*floor((${into}-${drop})/${perMinute}),0))`
  const field = (divisor: number, modulus: number) => `%{eif:mod(floor(${frame}/${divisor}),${modulus}):d:2}`
  const timecode = `${[field(nominal * 3600, 24), field(nominal * 60, 60), field(nominal, 60)].join(":")}${drop === 0 ? ":" : ";"}${field(1, nominal)}`
  return [
    `drawtext=fontfile=${escaped(burnIn.fontFile)}`,
    `text=${escaped(`${burnIn.prefix.replace(/[\\%]/g, "\\$&")}${timecode}`)}`,
    `fontsize=${burnIn.fontSize}`,
    "fontcolor=white",
    "box=1",
    "boxcolor=black",
    `boxborderw=${Math.ceil(burnIn.fontSize / 8)}`,
    ...placedOf(burnIn.position, Math.ceil(burnIn.fontSize / 2))
  ].join(":")
}

const timecodeStageOf = (burnIn: TimecodeBurnIn, base: number) => {
  if (burnIn.start.includes(";") && Number.isInteger(burnIn.frameRate)) throw new Error(`a drop-frame timecode (${burnIn.start}) counts 29.97 or 59.94 frames a second, not ${burnIn.frameRate}`)
  const start = framesOfTimecode(burnIn.start, burnIn.frameRate)
  return stageOf(() => timecodeGraphOf(burnIn, base, start))
}

const colorCorrectorGraphOf = ({ brightness, contrast, gamma, hue, saturation }: ColorCorrector) =>
  `eq=brightness=${(brightness - 50) / 50}:contrast=${contrast / 50}:saturation=${saturation / 50}:gamma=${gamma},hue=h=${hue}`

const padStageOf = ({ left, top }: Rectangle, width: number, height: number) => stageOf(() => `pad=w=${width}:h=${height}:x=${left}:y=${top}:color=black`)

interface Placed {
  readonly placement: Rectangle | undefined
  readonly width: number
  readonly height: number
  readonly sourceFrameRate: number
}

const processStageOf = (rendition: VideoRung, motions: ReadonlyArray<MotionFrames>, base: number, dvb: DvbBurn | undefined, { height, placement, sourceFrameRate, width }: Placed, last: Stage | undefined): Stage | undefined => {
  const { chromaPosition, colorCorrector, frameRate, frameRateConversion, noiseReducer, sharpen, timecodeBurnIn } = rendition
  const stages = [
    placement === undefined ? undefined : padStageOf(placement, width, height),
    rendition.telecine === undefined ? undefined : stageOf(() => "telecine=first_field=top:pattern=23", { retimed: telecinedRateOf(sourceFrameRate), inputRate: sourceFrameRate }),
    frameRateConversion === undefined || frameRate === undefined ? undefined : frameRateStageOf(frameRateConversion, frameRate),
    chromaPosition === undefined ? undefined : stageOf(() => `zscale=chromal=${CHROMA_LOCATIONS[chromaPosition]}`),
    colorCorrector === undefined ? undefined : stageOf(() => colorCorrectorGraphOf(colorCorrector), { remaps: () => true }),
    noiseReducer === undefined ? undefined : denoiserOf(noiseReducer, width, height),
    sharpen === undefined ? undefined : stageOf(() => `cas=strength=${sharpen}:planes=1`),
    overlayStageOf(rendition, motions, base, dvb),
    rendition.burnIn === undefined ? undefined : burnerOf(rendition.burnIn, base),
    timecodeBurnIn === undefined ? undefined : timecodeStageOf(timecodeBurnIn, base),
    rendition.embeddedCaptions === undefined ? undefined : captionerOf(rendition.embeddedCaptions, base),
    last
  ].filter((stage) => stage !== undefined)
  return stages.length === 0 ? undefined : stages.reduce(chained)
}

/** @internal */
export const BT709 = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false } as const

const CONVERTED = {
  "force-709": BT709,
  "force-601": { primaries: "smpte170m", transfer: "smpte170m", matrix: "smpte170m", fullRange: false },
  "force-hdr10": { primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: false },
  "force-hlg": { primaries: "bt2020", transfer: "hlg", matrix: "bt2020-ncl", fullRange: false },
  "force-p3d65-sdr": { primaries: "smpte432", transfer: "bt709", matrix: "bt709", fullRange: false },
  "force-p3d65-hdr": { primaries: "smpte432", transfer: "pq", matrix: "bt2020-ncl", fullRange: false },
  "force-p3dci": { primaries: "smpte431", transfer: "smpte428", matrix: "bt709", fullRange: false }
} as const satisfies Record<ColorSpaceConversion, WideVideoColorSpaceInit>

const TONE_CURVES = { "preserve-details": "hable", vibrant: "mobius" } as const satisfies Record<ToneMapper, string>

const curveOf = ({ toneMapper }: VideoRung) => TONE_CURVES[toneMapper === undefined ? "preserve-details" : toneMapper]

/** FFmpeg's `zscale` names, SMPTE ST 428's 2.6 gamma by its ITU-T H.273 code 17, which `zscale` names no constant for. */
const ZSCALE = {
  primaries: new Map([["bt709", "bt709"], ["bt470bg", "bt470bg"], ["smpte170m", "smpte170m"], ["bt2020", "bt2020"], ["smpte431", "smpte431"], ["smpte432", "smpte432"]]),
  transfer: new Map([["bt709", "bt709"], ["smpte170m", "smpte170m"], ["iec61966-2-1", "iec61966-2-1"], ["linear", "linear"], ["pq", "smpte2084"], ["hlg", "arib-std-b67"], ["smpte428", "17"]]),
  matrix: new Map([["rgb", "gbr"], ["bt709", "bt709"], ["bt470bg", "bt470bg"], ["smpte170m", "smpte170m"], ["bt2020-ncl", "bt2020nc"]])
}

/** FFmpeg's `colorspace` filter's names, which converts SDR into SDR of these transfers where `zscale` keeps the input's matrix. */
const COLORSPACE = {
  transfer: new Map([["bt709", "bt709"], ["smpte170m", "smpte170m"], ["iec61966-2-1", "iec61966-2-1"]]),
  matrix: new Map([["bt709", "bt709"], ["bt470bg", "bt470bg"], ["smpte170m", "smpte170m"]])
}

/** The nominal peak an HLG picture is converted to and from PQ at, ITU-R BT.2100's reference display. */
const HLG_PEAK_NITS = 1000

const isHdr = (transfer: string | null | undefined) => transfer === "pq" || transfer === "hlg"

type StatedColour = WideVideoColorSpaceInit & { readonly primaries: string; readonly transfer: string; readonly matrix: string }

const stated = (colorSpace: WideVideoColorSpaceInit): colorSpace is StatedColour => Boolean(colorSpace.primaries && colorSpace.transfer && colorSpace.matrix)

const sameColour = (a: WideVideoColorSpaceInit, b: WideVideoColorSpaceInit) =>
  a.primaries === b.primaries && a.transfer === b.transfer && a.matrix === b.matrix && (a.fullRange === true) === (b.fullRange === true)

const zscaled = (colorSpace: StatedColour, key: "primaries" | "transfer" | "matrix") => {
  const name = ZSCALE[key].get(colorSpace[key])
  if (name === undefined) throw new Error(`cannot convert a picture of ${key} ${colorSpace[key]}`)
  return name
}

const rangeOf = ({ fullRange }: WideVideoColorSpaceInit) => (fullRange === true ? "full" : "limited")

/**
 * The filters that convert a picture of `from` into `to`: HDR into SDR tone mapped in linear light by `tonemap`'s
 * `curve`; any other change of primaries, transfer or matrix by `zscale` through linear light, SDR's white placed at
 * `SDR_REFERENCE_WHITE_NITS` in HDR and HLG's peak at `HLG_PEAK_NITS` against PQ. `undefined` when they are the same, or
 * either leaves one of the three unstated, or `from` is RGB, which the encoder codes into the rung's colours itself.
 */
const colourGraphOf = (from: WideVideoColorSpaceInit, to: WideVideoColorSpaceInit | undefined, curve: string) => {
  if (to === undefined || !stated(from) || !stated(to) || from.matrix === "rgb" || sameColour(from, to)) return undefined
  const input = `tin=${zscaled(from, "transfer")}:pin=${zscaled(from, "primaries")}:min=${zscaled(from, "matrix")}:rin=${rangeOf(from)}`
  const output = `t=${zscaled(to, "transfer")}:m=${zscaled(to, "matrix")}:r=${rangeOf(to)}`
  const format = isHdr(to.transfer) ? "yuv420p10le" : "yuv420p"
  if (isHdr(from.transfer) && !isHdr(to.transfer)) return `zscale=${input}:t=linear:npl=100,format=gbrpf32le,zscale=p=${zscaled(to, "primaries")},tonemap=tonemap=${curve}:desat=0,zscale=${output},format=${format}`
  if (COLORSPACE.transfer.has(from.transfer) && COLORSPACE.transfer.has(to.transfer)) {
    const named = (names: ReadonlyMap<string, string>, name: string) => {
      const known = names.get(name)
      if (known === undefined) throw new Error(`cannot convert a picture of ${name} into SDR`)
      return known
    }
    const settings = (colorSpace: StatedColour, prefix: string) =>
      [`${prefix}space=${named(COLORSPACE.matrix, colorSpace.matrix)}`, `${prefix}trc=${named(COLORSPACE.transfer, colorSpace.transfer)}`, `${prefix}primaries=${colorSpace.primaries}`, `${prefix}range=${colorSpace.fullRange === true ? "pc" : "tv"}`].join(":")
    return `colorspace=${settings(to, "")}:${settings(from, "i")}:fast=0,format=${format}`
  }
  const peak = isHdr(from.transfer) ? HLG_PEAK_NITS : SDR_REFERENCE_WHITE_NITS
  const nominal = `:npl=${isHdr(to.transfer) ? peak : 100}`
  return `zscale=${input}:t=linear${nominal},format=gbrpf32le,zscale=p=${zscaled(to, "primaries")}:${output}${nominal},format=${format}`
}

/** An SDR rung states its source's colour when the source states all of it, BT.709 when it states none of it. */
const sdrColourOf = ({ fullRange, matrix, primaries, transfer }: WideVideoColorSpaceInit) => {
  if (matrix && primaries && transfer) return { colorSpace: { fullRange: fullRange === true, matrix, primaries, transfer } }
  return !matrix && !primaries && !transfer ? { colorSpace: BT709 } : {}
}

/** 10-bit where the source states it and the rung's codec encodes it; the codec's default depth otherwise. */
const sdrDepthOf = async (rendition: VideoRung, sourceConfig: VideoDecoderConfig | null) => {
  if (sourceConfig === null || extractVideoBitDepth(sourceConfig) !== 10) return {}
  return (await canEncodeVideo(rendition.codec, { bitDepth: 10 })) ? ({ bitDepth: 10 } as const) : {}
}

/** The colours a rung converts a source of `transfer` to: its `colorSpaceConversion`'s, BT.709 for `dynamicRange: "sdr"` of HDR, else none. */
const convertedOf = (rendition: VideoRung, transfer: string | null | undefined): WideVideoColorSpaceInit | undefined => {
  if (rendition.colorSpaceConversion !== undefined) return CONVERTED[rendition.colorSpaceConversion]
  return isHdr(transfer) && rendition.dynamicRange === "sdr" ? BT709 : undefined
}

/**
 * The bit depth and colours a rung encodes a source of `colorSpace` and decoder config `sourceConfig` at: those it
 * converts to, else an SDR source's as they are, at 10 bits when the source has them and the rung's codec can, else an
 * HDR source's at 10 bits. An HDR10 rung states its `hdr10Metadata`, else an HDR10 source's own `metadata`.
 */
const rungColourOf = async (rendition: VideoRung, colorSpace: WideVideoColorSpaceInit, metadata: HdrStaticMetadata | undefined, sourceConfig: VideoDecoderConfig | null) => {
  const converted = convertedOf(rendition, colorSpace.transfer)
  const target = converted === undefined ? colorSpace : converted
  if (!isHdr(target.transfer)) {
    if (converted === undefined) return { ...(await sdrDepthOf(rendition, sourceConfig)), ...sdrColourOf(colorSpace) }
    return { ...(isHdr(colorSpace.transfer) ? { bitDepth: 8 as const } : await sdrDepthOf(rendition, sourceConfig)), colorSpace: converted }
  }
  const { fullRange, matrix, primaries, transfer } = target
  const hdr = { bitDepth: 10, colorSpace: { fullRange: fullRange === true, matrix, primaries, transfer } } as const
  if (target.transfer !== "pq") return hdr
  if (rendition.hdr10Metadata !== undefined) return { ...hdr, hdrStaticMetadata: rendition.hdr10Metadata }
  return metadata === undefined || colorSpace.transfer !== "pq" ? hdr : { ...hdr, hdrStaticMetadata: metadata }
}

/**
 * Dolby Vision's levels by the pixel rate and width each allows, as FFmpeg's `libavcodec/dovi_rpuenc.c` tabulates them:
 * the level a rung states is the lowest that holds its picture.
 */
const DOLBY_VISION_LEVELS = [
  [1280 * 720 * 24, 1280],
  [1280 * 720 * 30, 1280],
  [1920 * 1080 * 24, 1920],
  [1920 * 1080 * 30, 2560],
  [1920 * 1080 * 60, 3840],
  [3840 * 2160 * 24, 3840],
  [3840 * 2160 * 30, 3840],
  [3840 * 2160 * 48, 3840],
  [3840 * 2160 * 60, 3840],
  [3840 * 2160 * 120, 3840],
  [3840 * 2160 * 120, 7680],
  [7680 * 4320 * 60, 7680],
  [7680 * 4320 * 120, 7680]
] as const

const doviLevelOf = (width: number, height: number, frameRate: number) => {
  const at = DOLBY_VISION_LEVELS.findIndex(([pixelRate, widest]) => width * height * frameRate <= pixelRate && width <= widest)
  if (at === -1) throw new Error(`no Dolby Vision level holds ${width}x${height} at ${frameRate} fps`)
  return at + 1
}

/** Whether a rung's look, a colour conversion or a LUT, changes the tone of a picture of `from` it converts `to`. */
const looksRemapped = (rendition: VideoRung, from: WideVideoColorSpaceInit, to: WideVideoColorSpaceInit | undefined) => colourGraphOf(from, to, curveOf(rendition)) !== undefined || rendition.lut !== undefined

/**
 * Whether a rung's pictures keep none of the source's dynamic metadata, a Dolby Vision RPU or HDR10+'s ST 2094-40: a
 * look or colour correction changes the tone or levels each maps from, and an interpolated frame has none of its own.
 * The look's and colour corrector's stages drop it from each frame, frame rate conversion's never times one with it.
 */
const remapped = (rendition: VideoRung, transfer: string | null) =>
  convertedOf(rendition, transfer) !== undefined || rendition.lut !== undefined || rendition.inverseTelecine === true || rendition.colorCorrector !== undefined || rendition.frameRateConversion !== undefined || rendition.telecine !== undefined

/**
 * The Dolby Vision a rung keeps of its source: profile 8, a single layer over a base it re-encodes (8.1 over HDR10, 8.2
 * over SDR, 8.4 over HLG), on an HEVC rung whose colours are the source's (not `remapped`), its level restated for the
 * `width` by `height` picture it codes at `frameRate`. Profile 5's base is not a picture an encoder makes, and profile
 * 7's enhancement layer is not re-encoded, so those rungs keep none.
 */
const rungDolbyVisionOf = (rendition: VideoRung, source: DoviConfig | undefined, transfer: string | null, width: number, height: number, frameRate: number): DoviConfig | undefined => {
  if (source?.profile !== 8 || source.blSignalCompatibilityId === 0 || !CODECS[rendition.codec].dolbyVision || remapped(rendition, transfer)) return undefined
  return { ...source, level: doviLevelOf(width, height, frameRate) }
}

/**
 * L1 of a `gbrp12le` picture: the least, greatest and mean over its pixels of max(R′, G′, B′), each a full-range 12-bit
 * PQ code, as Dolby's L1 analysis and dovi_tool define min_pq, max_pq and avg_pq; luma alone would understate a
 * saturated colour.
 */
const level1Of = (picture: Frame): DolbyVisionLevel1 => {
  const planes = [0, 1, 2].map((plane) => ({ bytes: picture.data![plane]!, stride: picture.linesize[plane]! }))
  let [minPq, maxPq, sum] = [4095, 0, 0]
  for (let y = 0; y < picture.height; y++) {
    for (let x = 0; x < picture.width; x++) {
      const pq = Math.max(...planes.map(({ bytes, stride }) => bytes.readUInt16LE(y * stride + 2 * x)))
      minPq = Math.min(minPq, pq)
      maxPq = Math.max(maxPq, pq)
      sum += pq
    }
  }
  return { minPq, maxPq, avgPq: Math.round(sum / (picture.width * picture.height)) }
}

/** Each picture given its own profile 8.1 RPU of `constant`, its L1 measured over the `active` rectangle and a scene cut where `sceneCutAt` says. */
const dolbyVisionStageOf = (constant: Omit<DolbyVisionRpuOptions, "level1" | "sceneCut">, active: Rectangle, sceneCutAt: (timestamp: number) => boolean): Stage => {
  const across = Math.max(1, Math.floor(active.width / DOLBY_VISION_L1_SUBSAMPLING))
  const down = Math.max(1, Math.floor(active.height / DOLBY_VISION_L1_SUBSAMPLING))
  const filter = FilterAPI.create(`crop=${active.width}:${active.height}:${active.left}:${active.top},scale=w=${across}:h=${down}:flags=neighbor+accurate_rnd+full_chroma_int:in_color_matrix=bt2020:in_range=tv:out_range=pc,format=gbrp12le`, {})
  return {
    add: async (sample) => {
      using frame = await avFrameOf(sample)
      const [measured] = await filter.processAll(frame)
      using picture = measured!
      const tagged = sample.clone()
      tagged.setDolbyVisionRpu(buildDolbyVisionProfile81Rpu({ ...constant, sceneCut: sceneCutAt(sample.timestamp), level1: level1Of(picture) }))
      return [tagged]
    },
    flush: async () => [],
    close: () => filter.close()
  }
}

const contentLightOf = (dolbyVision: DolbyVision, light: HdrStaticMetadata["contentLight"]) => {
  if (dolbyVision.l6Mode === "specify") return { maxContentLightLevel: dolbyVision.l6Metadata.maxCll, maxFrameAverageLightLevel: dolbyVision.l6Metadata.maxFall }
  if (light === undefined) return { maxContentLightLevel: 0, maxFrameAverageLightLevel: 0 }
  return { maxContentLightLevel: light.maxContentLightLevel, maxFrameAverageLightLevel: light.maxPicAverageLightLevel }
}

/**
 * The profile 8.1 a rung generates over its HDR10 pictures (`colour`), at the level of its `width` by `height` picture at
 * `frameRate`, and the stage writing each frame's RPU: L5 the bars `placement` leaves, L6 the rung's mastering display
 * with its own or the stated content light levels. Refused where the rung codes other than HDR10, where it states no
 * mastering display, and over a source of Dolby Vision, which is kept rather than generated.
 */
const generatedDolbyVisionOf = (dolbyVision: DolbyVision, source: RungSource, colour: { readonly colorSpace?: WideVideoColorSpaceInit; readonly hdrStaticMetadata?: HdrStaticMetadata }, placement: Rectangle | undefined, width: number, height: number, frameRate: number, sceneCutAt: (timestamp: number) => boolean) => {
  if (source.config?.dolbyVision !== undefined) throw new Error("the source carries Dolby Vision, which the rung keeps: state no dolbyVision")
  if (colour.colorSpace?.transfer !== "pq" || colour.colorSpace.primaries !== "bt2020") throw new Error("Dolby Vision profile 8.1 is generated over HDR10 pictures: the rung codes other than BT.2020 PQ")
  const { contentLight, masteringDisplay } = colour.hdrStaticMetadata === undefined ? {} : colour.hdrStaticMetadata
  if (masteringDisplay === undefined) throw new Error("Dolby Vision's L6 restates the HDR10 mastering display: the source states none, so give the rung hdr10Metadata")
  const active = placement === undefined ? { left: 0, top: 0, width, height } : placement
  const level5 = { left: active.left, top: active.top, right: width - active.left - active.width, bottom: height - active.top - active.height }
  const level6 = { maxDisplayMasteringLuminance: Math.round(masteringDisplay.maxDisplayMasteringLuminance / 10_000), minDisplayMasteringLuminance: masteringDisplay.minDisplayMasteringLuminance, ...contentLightOf(dolbyVision, contentLight) }
  return {
    config: { profile: 8, level: doviLevelOf(width, height, frameRate), blSignalCompatibilityId: 1, rpuPresent: true, elPresent: false, blPresent: true },
    stage: dolbyVisionStageOf({ level5, level6 }, active, sceneCutAt)
  }
}

const SHARPENING = { off: undefined, low: "cas=strength=0.4", high: "cas=strength=0.8" } as const satisfies Record<InputFilter["sharpening"], string | undefined>

const inputFiltersOf = (filter: InputFilter | undefined) => {
  if (filter === undefined) return []
  return [filter.deblock ? "deblock=filter=weak:block=4" : undefined, SHARPENING[filter.sharpening], filter.addTexture ? "noise=alls=4:allf=t" : undefined].filter((step) => step !== undefined)
}

/** The filters a rendition runs on a picture of `from` it converts `to`, in order, given the file its LUT is at; `undefined` for none. */
const preProcessGraphOf = (rendition: VideoRung, own: WideVideoColorSpaceInit, from: WideVideoColorSpaceInit, to: WideVideoColorSpaceInit | undefined, lutFile: string | undefined) => {
  const steps: Array<string> = []
  if (stated(from) && !sameColour(own, from)) steps.push(`setparams=color_primaries=${zscaled(from, "primaries")}:color_trc=${zscaled(from, "transfer")}:colorspace=${zscaled(from, "matrix")}:range=${from.fullRange === true ? "pc" : "tv"}`)
  if (rendition.inverseTelecine === true) steps.push("fieldmatch=order=auto:combmatch=full,yadif=deint=interlaced,decimate")
  if (rendition.deinterlace === true) steps.push("bwdif=mode=send_frame:parity=auto:deint=interlaced")
  steps.push(...inputFiltersOf(rendition.inputFilter))
  const colour = colourGraphOf(from, to, curveOf(rendition))
  if (colour !== undefined) steps.push(colour)
  else if (steps.length > 0 && isHdr(from.transfer)) steps.push("format=yuv420p10le")
  const shown = to === undefined ? from : to
  if (lutFile !== undefined) steps.push(`lut3d=file=${escaped(lutFile)}:interp=tetrahedral,format=${isHdr(shown.transfer) ? "yuv420p10le" : "yuv420p"}`)
  return steps.length === 0 ? undefined : steps.join(",")
}

/** What a rung's pre-processing depends on, so rungs asking for the same look of the same pictures share one graph. */
const lookOf = (rendition: VideoRung, to: WideVideoColorSpaceInit | undefined, frameRate: number) =>
  JSON.stringify([rendition.inverseTelecine === true ? frameRate : 0, rendition.deinterlace === true, curveOf(rendition), inputFiltersOf(rendition.inputFilter), to === undefined ? null : [to.primaries, to.transfer, to.matrix, to.fullRange === true], rendition.lut === undefined ? "" : base64Of(rendition.lut)])

const lutFileOf = async (cube: Uint8Array) => {
  const dir = await mkdtempDisposable(join(tmpdir(), "beeframe-lut-"))
  const path = join(dir.path, "lut.cube")
  try {
    await writeFile(path, cube)
  } catch (error) {
    await dir.remove()
    throw error
  }
  return { path, [Symbol.asyncDispose]: () => dir.remove() }
}

/** A rung as a look hands it pictures. @internal */
export interface Shown {
  readonly add: (picture: VideoSample) => Promise<void>
}

/** Each picture to every rung, closing those the caller was not handed. */
const delivered = async (rungs: ReadonlyArray<Shown>, pictures: ReadonlyArray<VideoSample>, given: VideoSample | undefined) => {
  for (const picture of pictures) {
    await Promise.all(rungs.map((rung) => rung.add(picture)))
    if (picture !== given) picture.close()
  }
}

/** A rung as a look delivers to it: the colours it states and the frame rate of the pictures it is built for. @internal */
export interface Looked extends Shown {
  readonly colorSpace: WideVideoColorSpaceInit | undefined
  readonly sourceFrameRate: number
}

/**
 * The rungs of one decode grouped by look: inverse telecine, deinterlacing, conversion to the colours the rung states
 * (tone mapping among it) and the LUT, at the source's size before any rung scales it, each look's graph and LUT file
 * made once and every picture run through it once for all its rungs. Each picture is converted from the colours it is
 * `show`n with, so an input of other colours, stitched or failed over to, is converted rather than mislabelled. The
 * pictures it is shown stay the caller's. @internal
 */
export const looksOf = () => {
  const made = new Map<string, Promise<Look>>()
  const looks: Array<Look> = []
  const luts = new AsyncDisposableStack()
  let showing: WideVideoColorSpaceInit = {}
  const lookFor = async (rendition: VideoRung, rung: Looked): Promise<Look> => {
    const lut = rendition.lut === undefined ? undefined : luts.use(await lutFileOf(rendition.lut)).path
    const remaps = () => looksRemapped(rendition, showing, rung.colorSpace)
    const retimed = rendition.inverseTelecine === true ? (rung.sourceFrameRate * 4) / 5 : undefined
    const look = { stage: stageOf((sample) => preProcessGraphOf(rendition, sample.colorSpace, showing, rung.colorSpace, lut), retimed === undefined ? { remaps } : { remaps, retimed, inputRate: rung.sourceFrameRate }), rungs: [] }
    looks.push(look)
    return look
  }
  return {
    join: async (rendition: VideoRung, rung: Looked) => {
      const key = lookOf(rendition, rung.colorSpace, rung.sourceFrameRate)
      const pending = made.get(key) ?? lookFor(rendition, rung)
      made.set(key, pending)
      const look = await pending
      look.rungs.push(rung)
    },
    /** `sample`, whose picture is in `colorSpace`, its own or what its input is stated to be, to every rung. */
    show: async (sample: VideoSample, colorSpace: WideVideoColorSpaceInit) => {
      showing = colorSpace
      await Promise.all(looks.map(async ({ rungs, stage }) => delivered(rungs, await stage.add(sample), sample)))
    },
    /** What each look's graph still holds, once the pictures end. */
    flush: async () => {
      await Promise.all(looks.map(async ({ rungs, stage }) => delivered(rungs, await stage.flush(), undefined)))
    },
    [Symbol.asyncDispose]: async () => {
      for (const { stage } of looks.splice(0)) stage.close()
      await luts.disposeAsync()
    }
  }
}

interface Look {
  readonly stage: Stage
  readonly rungs: Array<Shown>
}

/** @internal */
export type DecoderConfig = Awaited<ReturnType<InputVideoTrack["getDecoderConfig"]>>

/** The source picture a rung is built for: its display aspect, colour, decoder config and frame rate. @internal */
export interface RungSource {
  readonly aspect: number
  readonly displayHeight: number
  /** The display aspect of one coded pixel, which a crop's aspect is scaled by. */
  readonly pixelAspect: number
  readonly colorSpace: WideVideoColorSpaceInit
  readonly config: DecoderConfig
  readonly frameRate: number
}

/** How a rung is encoded: `base` the seconds its timeline is into the output's, which overlays and burn-ins are timed on. @internal */
export interface RungEncoding {
  readonly keyFrameInterval: number
  readonly hardwareAcceleration: HardwareAcceleration
  readonly threading: Threading
  readonly pass: EncoderPass | undefined
  readonly base: number
  readonly dvb: DvbBurn | undefined
  /** Whether the picture at this timestamp is coded as a key frame, beside those `keyFrameInterval` places. */
  readonly keyFrameAt: (timestamp: number) => boolean
  readonly onEncodedPacket: NonNullable<VideoSourceConfig["onEncodedPacket"]> | undefined
  /** Each frame's quantizer, its options stating `keyFrame` only to force one: a stated `false` drops the `keyFrameInterval`'s key frames, and a segment never closes while the quantizer holds. */
  readonly statMux: RungStatMux | undefined
}

type VideoSourceConfig = ConstructorParameters<typeof VideoSampleSource>[0]

const floorEven = (value: number) => Math.floor(value / 2) * 2

/** Where `contain-no-upscale` centres a picture of `aspect`, `shown` lines high, that fits a `width` by `height` rung unenlarged; `undefined` when it is scaled down. */
const unscaledOf = (aspect: number, shown: number, width: number, height: number): Rectangle | undefined => {
  const [across, down] = [floorEven(shown * aspect), floorEven(shown)]
  if (across >= width || down >= height) return undefined
  return { left: floorEven((width - across) / 2), top: floorEven((height - down) / 2), width: across, height: down }
}

/**
 * One video rung from pictures of `source`, as a look delivers them: sized by `rungSizeOf`, alpha discarded since no rung
 * carries it, every picture, of any size, fitted to it by its fit, resampled to its own frame rate where it states one, through
 * its processing stage (frame rate conversion, colour correction, denoise, sharpen, overlays and DVB subtitles, captions, timecode), and encoded by `encodingOf`.
 * `metadata` declares its Dolby Vision, at the level of the size it codes and the frame rate it runs at, its AFD and
 * timecode, and the frame rate it states (the source's under a timecode, which counts frames), for every track its packets
 * are written to. @internal
 */
export const videoRungOf = async (rendition: VideoRung, source: RungSource, encoding: RungEncoding) => {
  const { crop, position } = rendition
  const aspect = crop === undefined ? source.aspect : (crop.width * source.pixelAspect) / crop.height
  const { height, width, ...size } = rungSizeOf(rendition, aspect)
  if (position !== undefined && (position.left < 0 || position.top < 0 || position.left + position.width > width || position.top + position.height > height)) throw new Error(`the position ${position.width}x${position.height} at ${position.left},${position.top} falls outside the rung's ${width}x${height} picture`)
  const fit = size.fit === "contain-no-upscale" ? "contain" : size.fit
  const shown = crop === undefined ? source.displayHeight : crop.height
  const placement = size.fit === "contain-no-upscale" && position === undefined ? unscaledOf(aspect, shown, width, height) : position
  const placed = placement === undefined ? { width, height } : placement
  const sized: VideoTransformOptions = { width: placed.width, height: placed.height, fit, alpha: "discard" }
  if (crop !== undefined) sized.crop = crop
  const metadata: VideoTrackMetadata = {}
  if (rendition.frameRate !== undefined) {
    if (rendition.frameRateConversion === undefined) sized.frameRate = rendition.frameRate
    metadata.frameRate = rendition.frameRate
  } else if (rendition.inverseTelecine === true) metadata.frameRate = (source.frameRate * 4) / 5
  else if (rendition.telecine !== undefined) metadata.frameRate = telecinedRateOf(source.frameRate)
  const colour = await rungColourOf(rendition, source.colorSpace, source.config?.hdrStaticMetadata, source.config)
  let interval: number | undefined
  const sceneCutAt = (timestamp: number) => {
    const at = Math.floor(timestamp / encoding.keyFrameInterval)
    const cut = at !== interval || encoding.keyFrameAt(timestamp)
    interval = at
    return cut
  }
  const generated = rendition.dolbyVision === undefined ? undefined : generatedDolbyVisionOf(rendition.dolbyVision, source, colour, placement, width, height, rendition.frameRate ?? source.frameRate, sceneCutAt)
  const dolbyVision = generated === undefined ? rungDolbyVisionOf(rendition, source.config?.dolbyVision, source.colorSpace.transfer ?? null, width, height, rendition.frameRate ?? source.frameRate) : generated.config
  if (dolbyVision !== undefined) metadata.dolbyVision = dolbyVision
  if (rendition.afd !== undefined) metadata.activeFormatDescription = rendition.afd
  if (rendition.timecode !== undefined) {
    metadata.timecode = rendition.timecode
    if (metadata.frameRate === undefined) metadata.frameRate = source.frameRate
  }
  const { close, drain, transform } = stagedTransformOf(sized, processStageOf(rendition, await Promise.all((rendition.motionOverlays ?? []).map(motionFramesOf)), encoding.base, encoding.dvb, { placement, width, height, sourceFrameRate: source.frameRate }, generated?.stage))
  const configured: VideoSourceConfig = {
    ...encodingOf(rendition, colour, encoding.keyFrameInterval, encoding.hardwareAcceleration, encoding.pass, encoding.threading),
    sizeChangeBehavior: fit,
    transform
  }
  if (encoding.onEncodedPacket !== undefined) configured.onEncodedPacket = encoding.onEncodedPacket
  const { statMux } = encoding
  if (statMux !== undefined) configured.onEncodedPacket = (packet, meta) => {
    statMux.mux.report(statMux.program, packet.byteLength, packet.timestamp)
    return encoding.onEncodedPacket?.(packet, meta)
  }
  const encoder = new VideoSampleSource(configured)
  const optionsOf = (keyFrame: boolean) => {
    if (statMux === undefined) return keyFrame ? { keyFrame } : undefined
    const muxed = statMux.mux.encodeOptions(statMux.program)
    return keyFrame ? { ...muxed, keyFrame } : muxed
  }
  return {
    source: encoder,
    metadata,
    colorSpace: "colorSpace" in colour ? colour.colorSpace : undefined,
    sourceFrameRate: source.frameRate,
    add: (picture: VideoSample) => encoder.add(picture, optionsOf(encoding.keyFrameAt(picture.timestamp))),
    finish: async () => {
      await drain(encoder)
      encoder.close()
    },
    close
  }
}

/** A PNG decoded once as an 8-bit 4:2:0 BT.709 picture, its alpha over black. @internal */
export const stillOf = async (png: Uint8Array): Promise<VideoSample> => {
  await using demuxer = await Demuxer.open(Buffer.from(png))
  const stream = demuxer.video()
  if (stream === undefined) throw new Error("the image holds no picture")
  using decoder = await Decoder.create(stream)
  using filter = FilterAPI.create("premultiply=inplace=1,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv", {})
  for await (const frame of decoder.frames(demuxer.packets(stream.index))) {
    if (frame === null) break
    using held = frame
    const [picture] = [...(await filter.processAll(held)), ...(await filter.processAll(null))]
    if (picture !== undefined) return new VideoSample(new AvFrameVideoSampleResource(picture), { timestamp: 0, duration: 0, closedCaptions: null, dolbyVisionRpu: null, hdr10Plus: null })
  }
  throw new Error("the image decoded to no picture")
}

/** `text` drawn as `burnIn` draws it on a transparent `width` by `height` picture, cut to the rectangle it covers, as RGBA. @internal */
export const drawnTextOf = async (burnIn: Omit<BurnIn, "captions">, text: string, width: number, height: number) => {
  using blank = new VideoSample(new Uint8Array(width * height * 4), { format: "RGBA", codedWidth: width, codedHeight: height, timestamp: 0, duration: 0 })
  using frame = await avFrameOf(blank)
  using filter = FilterAPI.create(`format=rgba,${captionGraphOf({ ...burnIn, captions: [] }, text)},format=rgba`, {})
  const [drawn] = [...(await filter.processAll(frame)), ...(await filter.processAll(null))]
  using picture = drawn!
  const [stride, plane] = [picture.linesize[0]!, picture.data![0]!]
  const covered = (x: number, y: number) => plane[y * stride + x * 4 + 3]! > 0
  const rows = Array.from({ length: height }, (_, y) => y).filter((y) => Array.from({ length: width }, (_, x) => x).some((x) => covered(x, y)))
  if (rows.length === 0) return undefined
  const columns = Array.from({ length: width }, (_, x) => x).filter((x) => rows.some((y) => covered(x, y)))
  const [x, y] = [columns[0]!, rows[0]!]
  const [cut, high] = [columns.at(-1)! - x + 1, rows.at(-1)! - y + 1]
  const rgba = new Uint8Array(cut * high * 4)
  for (let row = 0; row < high; row++) rgba.set(plane.subarray((y + row) * stride + x * 4, (y + row) * stride + (x + cut) * 4), row * cut * 4)
  return { x, y, width: cut, height: high, rgba }
}
