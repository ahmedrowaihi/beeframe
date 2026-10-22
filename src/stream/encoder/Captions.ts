import { hexOf } from "beeframe/base/Bytes"
import { round3 } from "beeframe/base/Numbers"
import { DOMParser, type Element, type Node } from "@xmldom/xmldom"
import { ALL_FORMATS, EncodedPacketSink, Input, type Source, type SubtitleCue, type SubtitleTextRun, ttmlDocumentOf } from "mediabunny"
import { captionsOfPairs, EDM, EOC, type FieldPair, oddParity, popOnWordsOf, type Word } from "./Cea608.ts"

/** A run of a caption's text with one style; `text` may hold line breaks. `color` is a CSS colour keyword or `#rrggbb`. */
export interface Span {
  readonly text: string
  readonly bold: boolean
  readonly italic: boolean
  readonly underline: boolean
  readonly color: string | null
}

/**
 * The cue box as WebVTT states it, in percent of the video: `line` from the top, anchored at the box's
 * `lineAlign` edge, and `position` from the left, anchored at its `positionAlign` edge, `size` wide.
 */
export interface Placement {
  readonly line: number
  readonly lineAlign: "start" | "center" | "end"
  readonly position: number
  readonly positionAlign: "line-left" | "center" | "line-right"
  readonly size: number
}

/** One caption: milliseconds from the start of the media, its styled text, and where it shows; a `null` placement is the format's own default, bottom centre. */
export interface Caption {
  readonly start: number
  readonly end: number
  readonly spans: ReadonlyArray<Span>
  readonly align: "start" | "center" | "end" | "left" | "right"
  readonly placement: Placement | null
  readonly vertical: "rl" | "lr" | null
  readonly voice: string | null
}

const PLAIN: Omit<Span, "text"> = { bold: false, italic: false, underline: false, color: null }

/** WebVTT's default text colour classes (W3C WebVTT 5.1), the only colours a cue carries without a style sheet. */
const VTT_COLORS = new Map([
  ["#ffffff", "white"],
  ["#00ff00", "lime"],
  ["#00ffff", "cyan"],
  ["#ff0000", "red"],
  ["#ffff00", "yellow"],
  ["#ff00ff", "magenta"],
  ["#0000ff", "blue"],
  ["#000000", "black"]
])

const VTT_CLASSES = new Set(VTT_COLORS.values())

const pad = (value: number, width: number) => String(value).padStart(width, "0")

const clockOf = (ms: number, separator: "." | ",") =>
  `${pad(Math.floor(ms / 3_600_000), 2)}:${pad(Math.floor(ms / 60_000) % 60, 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}${separator}${pad(ms % 1000, 3)}`

const msOfClock = (text: string): number => {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/.exec(text.trim())
  if (match === null) throw new Error(`not a timestamp: ${text}`)
  const [, hours, minutes, seconds, ms] = match
  return Number(hours ?? 0) * 3_600_000 + Number(minutes) * 60_000 + Number(seconds) * 1000 + Number(ms)
}

const percent = (value: number) => `${round3(value)}%`

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

const unescapeEntities = (text: string) =>
  text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, "\u00a0").replace(/&lrm;/g, "\u200e").replace(/&rlm;/g, "\u200f").replace(/&amp;/g, "&")

const sameStyle = (a: Omit<Span, "text">, b: Omit<Span, "text">) =>
  a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.color === b.color

const merged = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> =>
  spans.reduce<Array<Span>>((out, span) => {
    const last = out.at(-1)
    if (span.text === "") return out
    if (last !== undefined && sameStyle(last, span)) out[out.length - 1] = { ...last, text: last.text + span.text }
    else out.push(span)
    return out
  }, [])

/** The plain text of a caption, line breaks kept. */
export const textOf = (caption: Pick<Caption, "spans">) => caption.spans.map((span) => span.text).join("")

const colorOf = (value: string): string => {
  const hex = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(value.trim())
  return hex === null ? value.trim().toLowerCase() : `#${hex[1]!.toLowerCase()}`
}

const vttClassOf = (color: string) => VTT_COLORS.get(color) ?? (VTT_CLASSES.has(color) ? color : null)

/** Tags as a stack, the inline grammar WebVTT and SRT share: each open tag changes the style until it closes. */
const spansOfMarkup = (markup: string, styleOf: (tag: string, attributes: string, style: Omit<Span, "text">) => Omit<Span, "text">): ReadonlyArray<Span> => {
  const spans: Array<Span> = []
  const stack: Array<Omit<Span, "text">> = [PLAIN]
  for (const [, close, tag, attributes, text] of markup.matchAll(/<(\/?)([a-zA-Z][\w.-]*|\d[\d:.]*)([^>]*)>|([^<]+|<)/g)) {
    const style = stack.at(-1)!
    if (text !== undefined) spans.push({ ...style, text: unescapeEntities(text) })
    else if (close === "/") {
      if (stack.length > 1) stack.pop()
    } else if (!/^\d/.test(tag!)) stack.push(styleOf(tag!, attributes!, style))
  }
  return merged(spans)
}

const vttStyle = (tag: string, _attributes: string, style: Omit<Span, "text">): Omit<Span, "text"> => {
  const [name, ...classes] = tag.split(".")
  if (name === "b") return { ...style, bold: true }
  if (name === "i") return { ...style, italic: true }
  if (name === "u") return { ...style, underline: true }
  const color = classes.find((each) => VTT_CLASSES.has(each))
  return color === undefined ? style : { ...style, color }
}

const ALIGNS: ReadonlyArray<Caption["align"]> = ["start", "center", "end", "left", "right"]

const alignOf = (value: string | null | undefined, fallback: Caption["align"]): Caption["align"] =>
  ALIGNS.find((align) => align === value) ?? fallback

const autoPositionOf = (align: Caption["align"]) => {
  if (align === "center") return 50
  return align === "right" || align === "end" ? 100 : 0
}

const autoPositionAlignOf = (align: Caption["align"]): Placement["positionAlign"] => {
  if (align === "center") return "center"
  return align === "right" || align === "end" ? "line-right" : "line-left"
}

const settingsOf = (text: string) => new Map(text.split(/\s+/).filter((each) => each.includes(":")).map((each) => [each.slice(0, each.indexOf(":")), each.slice(each.indexOf(":") + 1)]))

const percentOf = (value: string | undefined) => (value !== undefined && /^-?[\d.]+%$/.test(value) ? Number(value.slice(0, -1)) : null)

const vttPlacementOf = (settings: ReadonlyMap<string, string>, align: Caption["align"]): Placement | null => {
  const [lineValue, lineAlignValue] = (settings.get("line") ?? "").split(",")
  const [positionValue, positionAlignValue] = (settings.get("position") ?? "").split(",")
  const line = percentOf(lineValue)
  const position = percentOf(positionValue)
  const size = percentOf(settings.get("size"))
  if (line === null && position === null && size === null) return null
  const lineAlign = lineAlignValue === "center" || lineAlignValue === "end" ? lineAlignValue : "start"
  const positionAlign = positionAlignValue === "line-left" || positionAlignValue === "center" || positionAlignValue === "line-right" ? positionAlignValue : autoPositionAlignOf(align)
  return {
    line: line ?? 100,
    lineAlign: line === null ? "end" : lineAlign,
    position: position ?? autoPositionOf(align),
    positionAlign,
    size: size ?? 100
  }
}

/**
 * The cues of a WebVTT file. NOTE, STYLE and REGION blocks are read past, and a `line` stated as a line
 * number rather than a percentage reads as the default, since a line number means nothing without the
 * renderer's font size.
 */
export const parseWebvtt = (text: string): ReadonlyArray<Caption> => {
  const [head = "", ...blocks] = text.replace(/\r\n?/g, "\n").split(/\n{2,}/)
  if (!head.startsWith("WEBVTT")) throw new Error("a WebVTT file opens with WEBVTT")
  return blocks.flatMap((block): Array<Caption> => {
    const lines = block.split("\n").filter((line, at, all) => at < all.length - 1 || line !== "")
    const timing = lines.findIndex((line) => line.includes("-->"))
    if (timing === -1) return []
    const [from = "", rest = ""] = lines[timing]!.split("-->")
    const [to = "", ...settings] = rest.trim().split(/\s+/)
    const stated = settingsOf(settings.join(" "))
    const align = alignOf(stated.get("align"), "center")
    const verticalValue = stated.get("vertical")
    const markup = lines.slice(timing + 1).join("\n")
    const voice = /<v(?:\.[\w.-]+)?\s+([^>]+)>/.exec(markup)
    return [{
      start: msOfClock(from),
      end: msOfClock(to),
      spans: spansOfMarkup(markup, vttStyle),
      align,
      placement: vttPlacementOf(stated, align),
      vertical: verticalValue === "rl" || verticalValue === "lr" ? verticalValue : null,
      voice: voice === null ? null : voice[1]!.trim()
    }]
  })
}

const wrapped = (span: Span, open: (span: Span) => ReadonlyArray<readonly [string, string]>) =>
  open(span).reduceRight((inner, [before, after]) => `${before}${inner}${after}`, escapeXml(span.text))

const vttTags = (span: Span): ReadonlyArray<readonly [string, string]> => {
  const tags: Array<readonly [string, string]> = []
  const color = span.color === null ? null : vttClassOf(span.color)
  if (color !== null) tags.push([`<c.${color}>`, "</c>"])
  if (span.bold) tags.push(["<b>", "</b>"])
  if (span.italic) tags.push(["<i>", "</i>"])
  if (span.underline) tags.push(["<u>", "</u>"])
  return tags
}

const vttSettingsOf = (caption: Caption) => {
  const settings: Array<string> = []
  if (caption.vertical !== null) settings.push(`vertical:${caption.vertical}`)
  if (caption.placement !== null) {
    const { line, lineAlign, position, positionAlign, size } = caption.placement
    settings.push(`line:${percent(line)},${lineAlign}`, `position:${percent(position)},${positionAlign}`, `size:${percent(size)}`)
  }
  if (caption.align !== "center") settings.push(`align:${caption.align}`)
  return settings.length === 0 ? "" : ` ${settings.join(" ")}`
}

/** A WebVTT file of `captions`. A colour outside WebVTT's default classes is dropped. */
export const webvttOf = (captions: ReadonlyArray<Caption>): string =>
  [
    "WEBVTT\n",
    ...captions.map((caption) => {
      const body = caption.spans.map((span) => wrapped(span, vttTags)).join("")
      const voiced = caption.voice === null ? body : `<v ${caption.voice}>${body}</v>`
      return `${clockOf(caption.start, ".")} --> ${clockOf(caption.end, ".")}${vttSettingsOf(caption)}\n${voiced}\n`
    })
  ].join("\n")

const srtStyle = (tag: string, attributes: string, style: Omit<Span, "text">): Omit<Span, "text"> => {
  const name = tag.toLowerCase()
  if (name === "b") return { ...style, bold: true }
  if (name === "i") return { ...style, italic: true }
  if (name === "u") return { ...style, underline: true }
  const color = /color\s*=\s*"?([^"\s>]+)"?/i.exec(attributes)
  return name === "font" && color !== null ? { ...style, color: colorOf(color[1]!) } : style
}

/** `{\an1}` to `{\an9}`, the numeric-keypad positions SRT renderers read: 1–3 bottom, 4–6 middle, 7–9 top. */
const placementOfAn = (an: number): Pick<Caption, "align" | "placement"> => {
  const align = (["left", "center", "right"] as const)[(an - 1) % 3]!
  if (an <= 3) return { align, placement: null }
  const line = an <= 6 ? { line: 50, lineAlign: "center" as const } : { line: 10, lineAlign: "start" as const }
  return { align, placement: { ...line, position: autoPositionOf(align), positionAlign: autoPositionAlignOf(align), size: 100 } }
}

const anOf = (caption: Caption) => {
  const column = caption.align === "left" || caption.align === "start" ? 1 : 2
  const horizontal = caption.align === "right" || caption.align === "end" ? 3 : column
  if (caption.placement === null) return horizontal
  const { line, lineAlign } = caption.placement
  if (lineAlign === "center" || (line > 100 / 3 && line < 200 / 3)) return horizontal + 3
  return line <= 100 / 3 ? horizontal + 6 : horizontal
}

/** The cues of a SubRip file, with `<b>`, `<i>`, `<u>`, `<font color>` and a leading `{\anN}`. */
export const parseSrt = (text: string): ReadonlyArray<Caption> =>
  text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/).flatMap((block): Array<Caption> => {
    const lines = block.split("\n")
    const timing = lines.findIndex((line) => line.includes("-->"))
    if (timing === -1) return []
    const [from = "", to = ""] = lines[timing]!.split("-->").map((each) => each.trim().split(/\s+/)[0]!)
    const markup = lines.slice(timing + 1).join("\n").replace(/\n+$/, "")
    const an = /^\{\\an([1-9])\}/.exec(markup)
    return [{
      start: msOfClock(from),
      end: msOfClock(to),
      spans: spansOfMarkup(markup.replace(/\{\\[^}]*\}/g, ""), srtStyle),
      ...placementOfAn(an === null ? 2 : Number(an[1])),
      vertical: null,
      voice: null
    }]
  })

const srtTags = (span: Span): ReadonlyArray<readonly [string, string]> => {
  const tags: Array<readonly [string, string]> = []
  if (span.color !== null) tags.push([`<font color="${span.color}">`, "</font>"])
  if (span.bold) tags.push(["<b>", "</b>"])
  if (span.italic) tags.push(["<i>", "</i>"])
  if (span.underline) tags.push(["<u>", "</u>"])
  return tags
}

/** A SubRip file of `captions`: placement only as the nearest of the nine `{\anN}` positions; vertical text and voices are dropped. */
export const srtOf = (captions: ReadonlyArray<Caption>): string =>
  captions.map((caption, at) => {
    const an = anOf(caption)
    const body = caption.spans.map((span) => wrapped(span, srtTags)).join("")
    return `${at + 1}\n${clockOf(caption.start, ",")} --> ${clockOf(caption.end, ",")}\n${an === 2 ? "" : `{\\an${an}}`}${body}\n`
  }).join("\n")

const TT = "http://www.w3.org/ns/ttml"
const TTS = "http://www.w3.org/ns/ttml#styling"
const TTP = "http://www.w3.org/ns/ttml#parameter"

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly displayAlign: "before" | "center" | "after"
  readonly writingMode: "lrtb" | "tbrl" | "tblr"
}

/** Where a caption with no placement goes: the bottom of the 80% safe area. */
const DEFAULT_BOX: Box = { x: 10, y: 10, width: 80, height: 80, displayAlign: "after", writingMode: "lrtb" }

const ANCHOR = { "line-left": 0, center: 0.5, "line-right": 1 } as const

const writingModeOf = (vertical: Caption["vertical"]): Box["writingMode"] => {
  if (vertical === null) return "lrtb"
  return vertical === "rl" ? "tbrl" : "tblr"
}

const boxOf = (caption: Caption): Box => {
  const writingMode = writingModeOf(caption.vertical)
  if (caption.placement === null) return { ...DEFAULT_BOX, writingMode }
  const { line, lineAlign, position, positionAlign, size } = caption.placement
  const x = position - size * ANCHOR[positionAlign]
  if (lineAlign === "start") return { x, y: line, width: size, height: 100 - line, displayAlign: "before", writingMode }
  if (lineAlign === "end") return { x, y: 0, width: size, height: line, displayAlign: "after", writingMode }
  const half = Math.min(line, 100 - line)
  return { x, y: line - half, width: size, height: 2 * half, displayAlign: "center", writingMode }
}

const placementOfBox = (box: Box, align: Caption["align"]): Placement | null => {
  const same = (a: Box, b: Box) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.displayAlign === b.displayAlign
  if (same(box, { ...DEFAULT_BOX, writingMode: box.writingMode })) return null
  const positionAlign = autoPositionAlignOf(align)
  const vertical = {
    before: { line: box.y, lineAlign: "start" as const },
    center: { line: round3(box.y + box.height / 2), lineAlign: "center" as const },
    after: { line: round3(box.y + box.height), lineAlign: "end" as const }
  }[box.displayAlign]
  return { ...vertical, position: round3(box.x + box.width * ANCHOR[positionAlign]), positionAlign, size: box.width }
}

const runOf = ({ bold, color, italic, text, underline }: Span): SubtitleTextRun => {
  const run: SubtitleTextRun = { text, bold, italic, underline }
  if (color !== null) run.color = color
  return run
}

const cueOf = (caption: Caption): SubtitleCue => {
  const textAlign = caption.align === "center" ? {} : { textAlign: caption.align }
  const cue = {
    timestamp: caption.start / 1000,
    duration: (caption.end - caption.start) / 1000,
    text: textOf(caption),
    runs: caption.spans.map(runOf)
  }
  const vertical = caption.vertical === null ? {} : { writingMode: writingModeOf(caption.vertical) }
  if (caption.placement === null) return { ...cue, placement: { ...vertical, ...textAlign } }
  const { displayAlign, height, width, x, y } = boxOf(caption)
  return { ...cue, placement: { origin: { x, y }, extent: { width, height }, displayAlign, ...vertical, ...textAlign } }
}

/**
 * An IMSC1 Text Profile document of `captions` in `language` (BCP 47, its `xml:lang`), the fork's: one
 * region per placement, an unplaced caption in the default bottom one, styles on spans, times as media
 * clock time. Voices are dropped, their text kept.
 */
export const ttmlOf = (captions: ReadonlyArray<Caption>, language: string): string => ttmlDocumentOf({ cues: captions.map(cueOf), language, profile: "imsc1" })

/** A SMPTE-TT (SMPTE ST 2052-1) document of `captions`, as MediaConvert's SMPTE-TT destination: the document `ttmlOf` writes, under SMPTE-TT's full profile and namespace. */
export const smpteTtOf = (captions: ReadonlyArray<Caption>, language: string): string => ttmlDocumentOf({ cues: captions.map(cueOf), language, profile: "smpte-tt" })

/** An EBU-TT-D (EBU Tech 3380) document of `captions` in `language`, as MediaConvert's EBU-TT-D destination: the regions and styles `ttmlOf` writes, under EBU-TT-D's profile. Voices are dropped, their text kept. */
export const ebuTtDOf = (captions: ReadonlyArray<Caption>, language: string): string => ttmlDocumentOf({ cues: captions.map(cueOf), language, profile: "ebu-tt-d" })


interface Rates {
  readonly frameRate: number
  readonly subFrameRate: number
  readonly tickRate: number
}

/**
 * TTML 1 10.3.1: clock time, with fractions or frames, and offset time in h, m, s, ms, f or t, at the
 * rates TTML 1 6.2 defaults to: 30 frames, 1 sub-frame, and a tick a frame, or a second with no frame rate.
 */
const ttmlMsOf = (value: string, rates: Rates): number => {
  const clock = /^(\d+):(\d{2}):(\d{2})(?:\.(\d+)|:(\d+)(?:\.(\d+))?)?$/.exec(value.trim())
  if (clock !== null) {
    const [, hours, minutes, seconds, fraction, frames, subFrames] = clock
    const whole = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
    const framed = frames === undefined ? 0 : (Number(frames) + Number(subFrames ?? 0) / rates.subFrameRate) / rates.frameRate
    return Math.round((whole + Number(`0.${fraction ?? 0}`) + framed) * 1000)
  }
  const offset = /^([\d.]+)(h|m|s|ms|f|t)$/.exec(value.trim())
  const unit = new Map([["h", 3_600_000], ["m", 60_000], ["s", 1000], ["ms", 1], ["f", 1000 / rates.frameRate], ["t", 1000 / rates.tickRate]]).get(offset?.[2] ?? "")
  if (offset === null || unit === undefined) throw new Error(`not a TTML time expression: ${value}`)
  return Math.round(Number(offset[1]) * unit)
}

const children = (element: Element): ReadonlyArray<Element> => Array.from(element.childNodes).filter(isElement)

const local = (element: Element) => element.localName

const ttsOf = (element: Element, name: string) => element.getAttributeNS(TTS, name) || null

interface Inherited {
  readonly style: Omit<Span, "text">
  readonly align: Caption["align"]
}

const styledBy = (element: Element, styles: ReadonlyMap<string, Element>, inherited: Inherited): Inherited => {
  const referenced = (element.getAttribute("style") ?? "").split(/\s+/).flatMap((id) => {
    const style = styles.get(id)
    return style === undefined ? [] : [style]
  })
  return [...referenced, element].reduce<Inherited>((at, source) => {
    const weight = ttsOf(source, "fontWeight")
    const fontStyle = ttsOf(source, "fontStyle")
    const decoration = ttsOf(source, "textDecoration")
    const color = ttsOf(source, "color")
    return {
      style: {
        bold: weight === null ? at.style.bold : weight === "bold",
        italic: fontStyle === null ? at.style.italic : fontStyle === "italic" || fontStyle === "oblique",
        underline: decoration === null ? at.style.underline : decoration.includes("underline") && !decoration.includes("noUnderline"),
        color: color === null ? at.style.color : colorOf(color)
      },
      align: alignOf(ttsOf(source, "textAlign"), at.align)
    }
  }, inherited)
}

const pair = (value: string | null) => {
  const match = /^\s*(-?[\d.]+)%\s+(-?[\d.]+)%\s*$/.exec(value ?? "")
  return match === null ? null : [Number(match[1]), Number(match[2])] as const
}

const boxOfRegion = (region: Element | undefined): Box => {
  if (region === undefined) return DEFAULT_BOX
  const origin = pair(ttsOf(region, "origin")) ?? [0, 0]
  const extent = pair(ttsOf(region, "extent")) ?? [100, 100]
  const display = ttsOf(region, "displayAlign")
  const mode = ttsOf(region, "writingMode")
  return {
    x: origin[0],
    y: origin[1],
    width: extent[0],
    height: extent[1],
    displayAlign: display === "center" || display === "after" ? display : "before",
    writingMode: mode === "tbrl" || mode === "tblr" ? mode : "lrtb"
  }
}

const verticalOf = (mode: Box["writingMode"]): Caption["vertical"] => {
  if (mode === "lrtb") return null
  return mode === "tbrl" ? "rl" : "lr"
}

/**
 * The paragraphs of a TTML document as captions: times from `begin`, `end` and `dur` with the offsets
 * of every containing `body` and `div`, styles from attributes and referenced `<style>`s, placement
 * from the paragraph's region. A colour is kept as stated, but the one `<body>` states, the document's
 * default, which is no colour. Animation (`<set>`) and nested timing on
 * spans are not read.
 */
export const parseTtml = (text: string): ReadonlyArray<Caption> => {
  const document = new DOMParser().parseFromString(text, "text/xml")
  const root = document.documentElement
  if (root === null || local(root) !== "tt") throw new Error("a TTML document's root is <tt>")
  const parameter = (name: string) => root.getAttributeNS(TTP, name) || null
  const [numerator, denominator] = (parameter("frameRateMultiplier") ?? "1 1").split(/\s+/).map(Number)
  const frameRate = (Number(parameter("frameRate") ?? 30) * numerator!) / denominator!
  const rates = { frameRate, subFrameRate: Number(parameter("subFrameRate") ?? 1), tickRate: Number(parameter("tickRate") ?? (parameter("frameRate") === null ? 1 : frameRate)) }
  const all = Array.from(document.getElementsByTagNameNS(TT, "*"))
  const byId = (name: string) => new Map(all.filter((element) => local(element) === name).map((element) => [element.getAttribute("xml:id") ?? "", element]))
  const styles = byId("style")
  const regions = byId("region")
  const captions: Array<Caption> = []
  const visit = (element: Element, offset: number, inherited: Inherited, region: string | null) => {
    const name = local(element)
    const begin = element.getAttribute("begin")
    const start = offset + (begin ? ttmlMsOf(begin, rates) : 0)
    const own = styledBy(element, styles, inherited)
    const styled = name === "body" ? { ...own, style: { ...own.style, color: null } } : own
    const regionId = element.getAttribute("region") || region
    if (name === "p") {
      const end = element.getAttribute("end")
      const dur = element.getAttribute("dur")
      const lasting = dur ? ttmlMsOf(dur, rates) : 0
      const finish = end ? offset + ttmlMsOf(end, rates) : start + lasting
      const box = boxOfRegion(regionId === null ? undefined : regions.get(regionId))
      captions.push({
        start,
        end: finish,
        spans: tidied(spansOfNode(element, styles, styled.style)),
        align: styled.align,
        placement: placementOfBox(box, styled.align),
        vertical: verticalOf(box.writingMode),
        voice: null
      })
      return
    }
    for (const child of children(element)) visit(child, start, styled, regionId)
  }
  for (const body of children(root).filter((element) => local(element) === "body")) visit(body, 0, { style: PLAIN, align: "center" }, null)
  return captions.sort((a, b) => a.start - b.start)
}

/**
 * The captions a source's first TTML subtitle track carries, each document its packets hold read through `parseTtml`: an MXF timed
 * text track file (SMPTE ST 2067-5, the IMSC an IMF package carries) holds one document for the whole composition, timed from its
 * packet's start. An IMF composition's subtitle sequence is read from its CPL through the fork, one packet a cut and a repeat,
 * each document's times moved by its packet's `timestamp` less the `sourceTimestamp` its side data states and its captions
 * clipped to its packet. A document is read as UTF-8.
 */
export const extractTimedText = async (source: Source): Promise<ReadonlyArray<Caption>> => {
  using input = new Input({ source, formats: ALL_FORMATS })
  const [track] = await input.getSubtitleTracks({ filter: async (candidate) => (await candidate.getCodec()) === "ttml" })
  if (track === undefined) throw new Error("no TTML subtitle track to read timed text from")
  const captions: Array<Caption> = []
  for await (const { data, duration, sideData, timestamp } of new EncodedPacketSink(track).packets()) {
    const [shift, from, to] = [Math.round((timestamp - (sideData.sourceTimestamp ?? timestamp)) * 1000), Math.round(timestamp * 1000), Math.round((timestamp + duration) * 1000)]
    captions.push(...parseTtml(new TextDecoder().decode(data))
      .map((caption) => ({ ...caption, start: Math.max(caption.start + shift, from), end: Math.min(caption.end + shift, to) }))
      .filter(({ end, start }) => start < end))
  }
  return captions.sort((a, b) => a.start - b.start)
}

const isElement = (node: Node): node is Element => node.nodeType === 1

const spansOfNode = (element: Element, styles: ReadonlyMap<string, Element>, style: Omit<Span, "text">): Array<Span> =>
  Array.from(element.childNodes).flatMap((node): Array<Span> => {
    if (node.nodeType === 3) return [{ ...style, text: (node.nodeValue ?? "").replace(/\s+/g, " ") }]
    if (!isElement(node)) return []
    if (local(node) === "br") return [{ ...style, text: "\n" }]
    return local(node) === "span" ? spansOfNode(node, styles, styledBy(node, styles, { style, align: "center" }).style) : []
  })

/** XML's default whitespace handling (TTML 1 7.2.3): runs collapse to one space, and none survive at a line's ends. */
const tidied = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> => {
  const joined = merged(spans.map((span, at) => {
    const trimmedStart = at === 0 ? span.text.replace(/^ +/, "") : span.text
    return { ...span, text: at === spans.length - 1 ? trimmedStart.replace(/ +$/, "") : trimmedStart }
  }))
  return merged(joined.map((span, at) => {
    const next = joined[at + 1]?.text.startsWith("\n") === true ? span.text.replace(/ +$/, "") : span.text
    const previous = joined[at - 1]?.text.endsWith("\n") === true ? next.replace(/^ +/, "") : next
    return { ...span, text: previous.replace(/ *\n */g, "\n") }
  }))
}

/** The frame rate SCC timecodes count at, NTSC's 29.97, drop-frame (`HH:MM:SS;FF`) or not (`HH:MM:SS:FF`). */
export const SCC_FRAME_RATE = 30000 / 1001

const SCC_HEADER = "Scenarist_SCC V1.0"

const droppedPerMinute = (frameRate: number) => Math.round(frameRate / 15)

/**
 * The frames a SMPTE timecode counts at `frameRate`: `HH:MM:SS:FF`, or `HH:MM:SS;FF` drop-frame at 29.97 or 59.94, whose
 * frame numbers skip 2 or 4 at each minute but every tenth. @internal
 */
export const framesOfTimecode = (timecode: string, frameRate: number) => {
  const match = /^(\d{2}):(\d{2}):(\d{2})([:;])(\d{2,3})$/.exec(timecode)
  if (match === null) throw new Error(`${timecode} is not a timecode: HH:MM:SS:FF, or HH:MM:SS;FF for drop-frame`)
  const [, hours, minutes, seconds, separator, frames] = match
  const elapsedMinutes = Number(hours) * 60 + Number(minutes)
  const counted = (elapsedMinutes * 60 + Number(seconds)) * Math.round(frameRate) + Number(frames)
  return separator === ";" ? counted - droppedPerMinute(frameRate) * (elapsedMinutes - Math.floor(elapsedMinutes / 10)) : counted
}

/** SMPTE 12M drop-frame at a fractional rate: two frame numbers skipped each minute but every tenth. */
const timecodeOfFrames = (frame: number, frameRate: number) => {
  const nominal = Math.round(frameRate)
  const drop = Number.isInteger(frameRate) ? 0 : droppedPerMinute(frameRate)
  const perTenMinutes = nominal * 600 - drop * 9
  const remainder = frame % perTenMinutes
  const skipped = remainder > drop ? drop * Math.floor((remainder - drop) / (nominal * 60 - drop)) : 0
  const counted = frame + drop * 9 * Math.floor(frame / perTenMinutes) + skipped
  const seconds = Math.floor(counted / nominal)
  return `${pad(Math.floor(seconds / 3600), 2)}:${pad(Math.floor(seconds / 60) % 60, 2)}:${pad(seconds % 60, 2)}${drop === 0 ? ":" : ";"}${pad(counted % nominal, 2)}`
}

/**
 * The captions of a Scenarist SCC file, decoded as CEA-608 CC1: each line's byte pairs sent one a
 * frame from its timecode at `frameRate` (`SCC_FRAME_RATE`). A caption still showing at the last pair
 * ends there.
 */
export const parseScc = (text: string, frameRate: number): ReadonlyArray<Caption> => {
  const [header, ...lines] = text.replace(/^﻿/, "").split(/\r?\n/)
  if (header?.trim() !== SCC_HEADER) throw new Error(`an SCC file opens with ${SCC_HEADER}`)
  const pairs = lines.flatMap((line): Array<FieldPair> => {
    const [timecode, ...words] = line.trim().split(/\s+/)
    if (timecode === undefined || timecode === "") return []
    const first = framesOfTimecode(timecode, frameRate)
    return words.map((word, at) => {
      if (!/^[0-9a-f]{4}$/i.test(word)) throw new Error(`not an SCC byte pair: ${word} at ${timecode}`)
      return { time: (first + at) / frameRate, byte0: parseInt(word.slice(0, 2), 16), byte1: parseInt(word.slice(2), 16) }
    })
  })
  return captionsOfPairs(1, pairs, pairs.at(-1)?.time ?? 0)
}

/**
 * A Scenarist SCC file of `captions` as pop-on CEA-608 CC1 at `frameRate` (`SCC_FRAME_RATE`, written
 * drop-frame), as MediaConvert writes it: each caption's lines on the bottom rows at column 0, loaded
 * before its start frame, shown by an end of caption on it, and erased at its end frame unless the next
 * caption starts within two frames and replaces it. Control codes are sent twice and every byte carries
 * odd parity. Styles and placement are dropped; text 608 cannot carry, or a caption too close to the one
 * before it to be loaded in time, is an error.
 */
export const sccOf = (captions: ReadonlyArray<Caption>, frameRate: number): string => {
  const slots = new Map<number, Word>()
  const place = (frame: number, word: Word) => {
    if (slots.has(frame)) throw new Error(`two control codes fall on ${timecodeOfFrames(frame, frameRate)}: captions there are closer than two frames`)
    slots.set(frame, word)
  }
  const frameOf = (ms: number) => Math.round((ms * frameRate) / 1000)
  const sorted = [...captions].sort((a, b) => a.start - b.start)
  for (const [at, caption] of sorted.entries()) {
    const next = sorted[at + 1]
    place(frameOf(caption.start), EOC)
    place(frameOf(caption.start) + 1, EOC)
    if (next === undefined || frameOf(next.start) >= frameOf(caption.end) + 2) {
      place(frameOf(caption.end), EDM)
      place(frameOf(caption.end) + 1, EDM)
    }
  }
  for (const [at, caption] of sorted.entries()) {
    const words = popOnWordsOf(textOf(caption).split("\n"))
    const floor = at === 0 ? 0 : frameOf(sorted[at - 1]!.start) + 2
    let from = frameOf(caption.start) - words.length
    while (from >= floor && words.some((_, n) => slots.has(from + n))) from--
    if (from < floor) throw new Error(`the caption at ${timecodeOfFrames(frameOf(caption.start), frameRate)} needs ${words.length} frames to load before it`)
    for (const [n, word] of words.entries()) slots.set(from + n, word)
  }
  const frames = [...slots.keys()].sort((a, b) => a - b)
  const lines: Array<string> = []
  for (const [at, frame] of frames.entries()) {
    const word = hexOf(Uint8Array.from(slots.get(frame)!, oddParity))
    if (frames[at - 1] === frame - 1) lines[lines.length - 1] += ` ${word}`
    else lines.push(`${timecodeOfFrames(frame, frameRate)}\t${word}`)
  }
  return `${SCC_HEADER}\n\n${lines.join("\n\n")}\n`
}

/** The class a SAMI file's paragraphs name for their language. */
const SAMI_CLASS = "CC"

/**
 * A SAMI file of `captions` in `language` (BCP 47), as MediaConvert's SAMI destination: a `<SYNC>` per caption and a
 * `&nbsp;` one where it clears, styles as `<b>`, `<i>`, `<u>` and `<font color>`, lines as `<br>`. Placement is dropped.
 */
export const samiOf = (captions: ReadonlyArray<Caption>, language: string): string => {
  const syncs = captions.flatMap((caption, at) => {
    const shown = `<SYNC Start=${caption.start}><P Class=${SAMI_CLASS}>${caption.spans.map((span) => wrapped(span, srtTags)).join("").replaceAll("\n", "<br>")}</P></SYNC>`
    const next = captions[at + 1]
    return next !== undefined && next.start <= caption.end ? [shown] : [shown, `<SYNC Start=${caption.end}><P Class=${SAMI_CLASS}>&nbsp;</P></SYNC>`]
  })
  const head = ["<SAMI>", "<HEAD>", `<STYLE TYPE="text/css">`, "<!--", "P { font-family: Arial; text-align: center; }", `.${SAMI_CLASS} { Name: ${escapeXml(language)}; lang: ${escapeXml(language)}; }`, "-->", "</STYLE>", "</HEAD>", "<BODY>"]
  return [...head, ...syncs, "</BODY>", "</SAMI>", ""].join("\n")
}

/** The captions of a SAMI (`.smi`) file: each `<SYNC>`'s first paragraph shown until the next `<SYNC>`, a blank one clearing it, the last one ignored as it states no end. */
export const parseSami = (text: string): ReadonlyArray<Caption> => {
  const syncs = [...text.matchAll(/<sync\s+start\s*=\s*"?(\d+)"?[^>]*>([\s\S]*?)(?=<sync|<\/body|$)/gi)]
  return syncs.flatMap(([, start, body], at): Array<Caption> => {
    const next = syncs[at + 1]
    const paragraph = /<p[^>]*>([\s\S]*?)(?:<\/p>|$)/i.exec(body!)
    const markup = (paragraph === null ? body! : paragraph[1]!).replace(/\s*\n\s*/g, " ").replace(/\s*<br\s*\/?>\s*/gi, "\n").trim()
    const spans = spansOfMarkup(markup, srtStyle)
    if (next === undefined || textOf({ spans }).trim() === "") return []
    return [{ start: Number(start), end: Number(next[1]), spans, align: "center", placement: null, vertical: null, voice: null }]
  })
}

/** EBU Tech 3264's disk format codes and the frame rate each counts timecodes in. */
const STL_FRAME_RATES = new Map([["STL25.01", 25], ["STL30.01", 30]])

/** Teletext's alphanumeric colour codes 0x00 to 0x07, which EBU-STL's text field carries. */
const STL_COLORS = ["#000000", "#ff0000", "#00ff00", "#ffff00", "#0000ff", "#ff00ff", "#00ffff", "#ffffff"]

/** ISO/IEC 6937's non-spacing diacritics, each written before the letter it marks. */
const ISO_6937_MARKS = new Map([[0xc1, "̀"], [0xc2, "́"], [0xc3, "̂"], [0xc4, "̃"], [0xc5, "̄"], [0xc6, "̆"], [0xc7, "̇"], [0xc8, "̈"], [0xca, "̊"], [0xcb, "̧"], [0xcd, "̋"], [0xce, "̨"], [0xcf, "̌"]])

const STL_STYLES = new Map<number, Partial<Omit<Span, "text">>>([[0x80, { italic: true }], [0x81, { italic: false }], [0x82, { underline: true }], [0x83, { underline: false }]])

/** One subtitle's text field: ISO/IEC 6937 text, `0x8a` a line break, italics, underline and teletext colours as their codes, `0x8f` filling each block's unused bytes. */
const stlSpansOf = (field: ReadonlyArray<number>): ReadonlyArray<Span> => {
  const spans: Array<Span> = []
  let [style, text, mark] = [PLAIN, "", ""]
  const push = () => {
    if (text !== "") spans.push({ ...style, text: text.normalize("NFC") })
    text = ""
  }
  for (const byte of field) {
    if (byte === 0x8f) continue
    const styled = STL_STYLES.get(byte)
    if (byte === 0x8a) text += "\n"
    else if (styled !== undefined || byte <= 0x07) {
      push()
      style = { ...style, ...(styled === undefined ? { color: STL_COLORS[byte]! } : styled) }
    } else if (ISO_6937_MARKS.has(byte)) mark = ISO_6937_MARKS.get(byte)!
    else if (byte >= 0x20 && byte < 0x7f) {
      text += String.fromCharCode(byte) + mark
      mark = ""
    }
  }
  push()
  const lined = spans.map((span) => ({ ...span, text: span.text.replace(/ *\n[\n ]*/g, "\n") }))
  if (lined.length > 0) {
    lined[0] = { ...lined[0]!, text: lined[0]!.text.trimStart() }
    lined[lined.length - 1] = { ...lined.at(-1)!, text: lined.at(-1)!.text.trimEnd() }
  }
  return merged(lined)
}

const STL_ALIGNS = new Map<number, Caption["align"]>([[1, "left"], [2, "center"], [3, "right"]])

/**
 * The subtitles of an EBU-STL file (EBU Tech 3264), as MediaConvert's STL input: each TTI block's text field joined
 * across its extension blocks, user data and comments skipped, timed by its TCI and TCO at the disk format code's frame
 * rate and counted from the GSI block's start of programme (TCP), its justification code its alignment.
 */
export const parseEbuStl = (bytes: Uint8Array): ReadonlyArray<Caption> => {
  const latin = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  const frameRate = STL_FRAME_RATES.get(latin(3, 11))
  if (frameRate === undefined) throw new Error(`not an EBU-STL file: disk format code ${JSON.stringify(latin(3, 11))}`)
  const programme = /^(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(latin(256, 264))
  const msOf = ([hours, minutes, seconds, frames]: ReadonlyArray<number>) => (hours! * 3600 + minutes! * 60 + seconds!) * 1000 + Math.round((frames! * 1000) / frameRate)
  const start = programme === null ? 0 : msOf(programme.slice(1).map(Number))
  const captions: Array<Caption> = []
  let field: Array<number> = []
  for (let at = 1024; at + 128 <= bytes.length; at += 128) {
    const extension = bytes[at + 3]!
    if (extension === 0xfe || bytes[at + 15] === 1) continue
    field.push(...bytes.subarray(at + 16, at + 128))
    if (extension !== 0xff) continue
    const spans = stlSpansOf(field)
    field = []
    if (textOf({ spans }) === "") continue
    const align = STL_ALIGNS.get(bytes[at + 14]!)
    captions.push({ start: msOf([...bytes.subarray(at + 5, at + 9)]) - start, end: msOf([...bytes.subarray(at + 9, at + 13)]) - start, spans, align: align === undefined ? "center" : align, placement: null, vertical: null, voice: null })
  }
  return captions
}
