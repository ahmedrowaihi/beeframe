import { round3 } from "beeframe/base/Numbers"
import { type Fault, isPlaylistFault, type PlaylistFault } from "beeframe/spec/media/Spec"
import { changing, type FaultedPlaylist, type Held, holdOf, settle, type StaleFault } from "./Held.ts"
import { crOf, type Group, parsedOf, skippedOf, TAG, type TrackName } from "beeframe/breaks/Hls"
import type { RunSegments } from "./Segments.ts"
import type { HlsPlaylist } from "mediabunny"

type Of<K extends PlaylistFault["kind"]> = Extract<PlaylistFault, { kind: K }>

interface PlaylistFaulting {
  readonly text: string
  readonly faults: ReadonlyArray<Fault>
  readonly tracks: ReadonlyArray<TrackName>
  readonly msn0: RunSegments["msn0"]
  readonly held: Held
  readonly now: number
  /** The playlist URL a held copy is kept under. */
  readonly key: string
}

interface Page {
  readonly lines: Array<string | null>
  readonly groups: ReadonlyArray<Group>
  readonly sequenceAt: number
  readonly sequence: number
  readonly first: number
  readonly last: number
  readonly cr: string
  readonly frozen: Held["stale"]
}

interface Draft {
  readonly changed: ReadonlySet<PlaylistFault>
  readonly shift: number
  readonly dropped: boolean
  readonly freeze: StaleFault | null
  readonly ending: { readonly fault: PlaylistFault; readonly at: number } | null
}

const pageOf = (text: string, frozen: Held["stale"]): Page => {
  const { groups, lines } = parsedOf(text)
  const sequenceAt = lines.findIndex((line) => TAG.sequence.test(line))
  const sequence = sequenceAt === -1 ? 0 : Number(TAG.sequence.exec(lines[sequenceAt]!)![1])
  const first = sequence + skippedOf(text)
  return { lines: [...lines], groups, sequenceAt, sequence, first, last: first + groups.length - 1, cr: crOf(text), frozen }
}
const indexOf = ({ first, last }: Page, msn: number) => (msn >= first && msn <= last ? msn - first : null)

const dropSegment = (page: Page, draft: Draft, fault: Of<"drop-segment">, target: number): Draft => {
  const index = indexOf(page, target)
  if (index === null) return draft
  const { lines } = page
  const { from, uriAt } = page.groups[index]!
  for (let at = from; at < uriAt; at++) {
    if (lines[at] !== null && TAG.segment.test(lines[at]!)) lines[at] = null
  }
  lines[uriAt] = null
  return { ...changing(draft, fault), dropped: true }
}

const gap = (page: Page, draft: Draft, fault: Of<"gap">, target: number): Draft => {
  const index = indexOf(page, target)
  const { cr, groups, lines } = page
  if (index === null || lines[groups[index]!.uriAt] === null) return draft
  const { from, uriAt } = groups[index]!
  if (lines.slice(from, uriAt).some((line) => line !== null && TAG.gap.test(line))) return draft
  lines[uriAt] = `#EXT-X-GAP${cr}\n${lines[uriAt]}`
  return changing(draft, fault)
}

const stale = (page: Page, draft: Draft, fault: Of<"stale-playlist">, target: number): Draft =>
  page.frozen[fault.track] === undefined && page.last >= target && draft.freeze === null ? { ...draft, freeze: fault } : draft

const sequenceShift = (page: Page, draft: Draft, fault: Of<"sequence-shift">, target: number): Draft =>
  page.last >= target ? { ...changing(draft, fault), shift: draft.shift + fault.by } : draft

const endEarly = ({ first, groups, last }: Page, draft: Draft, fault: Of<"endlist-early">, target: number | null): Draft =>
  groups.length > 0 && last >= (target ?? last) && draft.ending === null ? { ...draft, ending: { fault, at: Math.max(target ?? last, first) } } : draft

const removed = ({ lines }: Page, draft: Draft, fault: Of<"endlist-remove"> | Of<"hide-discontinuity">, tag: RegExp): Draft => {
  let next = draft
  for (let at = 0; at < lines.length; at++) {
    if (lines[at] === null || !tag.test(lines[at]!)) continue
    lines[at] = null
    next = changing(next, fault)
  }
  return next
}

const extinf = (page: Page, draft: Draft, fault: Of<"extinf">, target: number | null): Draft => {
  const { groups, lines } = page
  let next = draft
  for (let index = target === null ? 0 : (indexOf(page, target) ?? groups.length); index < groups.length; index++) {
    for (let at = groups[index]!.from; at < groups[index]!.uriAt; at++) {
      const found = lines[at] === null ? null : TAG.extinf.exec(lines[at]!)
      if (found === null) continue
      lines[at] = `#EXTINF:${round3(Number(found[1]) * fault.factor)}${lines[at]!.slice(found[0].length)}`
      next = changing(next, fault)
    }
    if (target !== null) break
  }
  return next
}

const applied = (page: Page, draft: Draft, fault: PlaylistFault, target: number | null): Draft => {
  switch (fault.kind) {
    case "drop-segment":
      return dropSegment(page, draft, fault, target!)
    case "gap":
      return gap(page, draft, fault, target!)
    case "stale-playlist":
      return stale(page, draft, fault, target!)
    case "sequence-shift":
      return sequenceShift(page, draft, fault, target!)
    case "endlist-early":
      return endEarly(page, draft, fault, target)
    case "endlist-remove":
      return removed(page, draft, fault, TAG.endlist)
    case "hide-discontinuity":
      return removed(page, draft, fault, TAG.discontinuity)
    case "extinf":
      return extinf(page, draft, fault, target)
  }
}

/** A dropped segment's successor states its EXT-X-BYTERANGE offset, which was implied by the one dropped. */
const restateByteRanges = (page: Page, text: string) => {
  const ends = new Map<string, number>()
  const original = text.split("\n")
  page.groups.forEach(({ from, uriAt: uri }) => {
    for (let at = from; at < uri; at++) {
      const found = TAG.byterange.exec(original[at]!)
      if (found === null) continue
      const offset = found[2] === undefined ? ends.get(original[uri]!.trim()) : Number(found[2].slice(1))
      if (offset === undefined) continue
      ends.set(original[uri]!.trim(), offset + Number(found[1]))
      if (found[2] === undefined && page.lines[at] !== null) page.lines[at] = `#EXT-X-BYTERANGE:${found[1]}@${offset}${page.lines[at]!.slice(found[0].length)}`
    }
  })
}

const shiftSequence = ({ cr, lines, sequence, sequenceAt }: Page, shift: number) => {
  const value = Math.max(0, sequence + shift)
  if (sequenceAt === -1) lines[0] = `${lines[0]}\n#EXT-X-MEDIA-SEQUENCE:${value}${cr}`
  else lines[sequenceAt] = lines[sequenceAt]!.replace(/:\d+/, `:${value}`)
}

const cutAfter = (page: Page, cut: { readonly at: number; readonly endlist: boolean } | null, text: string): boolean => {
  const { cr, first, groups, last, lines } = page
  if (cut === null || groups.length === 0 || last < cut.at) return false
  lines.splice(groups[Math.max(cut.at, first) - first]!.uriAt + 1, Infinity, ...(cut.endlist ? [`#EXT-X-ENDLIST${cr}`] : []), ...(text.endsWith("\n") ? [""] : []))
  return true
}

/**
 * The run's copy of a media playlist with its playlist faults applied. Only a faulted segment's own lines,
 * EXT-X-MEDIA-SEQUENCE and the targeted tags change.
 */
export const faultPlaylist =({ faults, held, key, msn0, now, text, tracks }: PlaylistFaulting): FaultedPlaylist => {
  const own = faults.filter((fault): fault is PlaylistFault => isPlaylistFault(fault) && tracks.includes(fault.track))
  if (own.length === 0) return { text, faults: [], held, shift: 0 }
  const state = holdOf(held, tracks, now)
  const copy = state.hold?.value.copies[key]
  if (copy !== undefined) return { ...copy, held: state.held }

  const page = pageOf(text, state.held.stale)
  const { changed, dropped, ending, freeze, shift } = own.reduce<Draft>((draft, fault) => {
    const firstOfTrack = msn0[fault.track]
    if (firstOfTrack === undefined) return draft
    return applied(page, draft, fault, "segment" in fault && fault.segment !== undefined ? firstOfTrack + fault.segment - 1 : null)
  }, { changed: new Set(), shift: 0, dropped: false, freeze: null, ending: null })
  if (dropped) restateByteRanges(page, text)
  if (shift !== 0) shiftSequence(page, shift)
  const { hold } = state
  const ends = ending === null ? null : { at: ending.at, endlist: true }
  const cut = hold !== null
    ? cutAfter(page, { at: msn0[hold.track]! + hold.value.at - 1, endlist: hold.kind === "ended" }, text)
    : cutAfter(page, ends, text)
  const settled = settle(state.held, {
    text: changed.size === 0 && !cut && freeze === null ? text : page.lines.filter((line) => line !== null).join("\n"),
    faults: [...changed],
    key,
    now,
    hold,
    cut,
    ending: ending === null ? null : { fault: ending.fault, at: ending.at - msn0[ending.fault.track]! + 1 },
    freeze: freeze === null ? null : { fault: freeze, at: page.last - msn0[freeze.track]! + 1 }
  })
  return { ...settled, shift }
}

/** Why a playlist fault cannot be expressed in this stream, empty when every one can; `media` is each track's first media playlist that a stale-playlist would freeze. */
export const hlsRefusals = (media: Readonly<Partial<Record<TrackName, HlsPlaylist>>>, faults: ReadonlyArray<Fault>): ReadonlyArray<string> =>
  faults.filter(isPlaylistFault).flatMap((fault): Array<string> => {
    switch (fault.kind) {
      case "drop-segment":
      case "gap":
      case "sequence-shift":
      case "hide-discontinuity":
      case "extinf":
      case "endlist-early":
      case "endlist-remove":
        return []
      case "stale-playlist": {
        const playlist = media[fault.track]
        if (playlist === undefined) return [`stale-playlist: the master lists no ${fault.track} playlist to reload`]
        return playlist.kind === "media" && (playlist.endlist || playlist.playlistType === "VOD")
          ? [`stale-playlist: the ${fault.track} playlist is VOD (EXT-X-ENDLIST), and a VOD playlist is never reloaded`]
          : []
      }
    }
  })
