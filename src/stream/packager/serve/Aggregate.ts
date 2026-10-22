// A live window served in segments of `joined` pushed segments each (MediaPackage's SegmentDurationSeconds as a
// multiple of the input's): segment `g` is pushed segments `g * joined` to `g * joined + joined - 1` end to end, a
// CMAF segment of several fragments. Numbering is the push's divided, so every instance lists the same segments; a
// group is listed only once whole and within one Period, so a source change drops the group it falls inside.
// Parts are the push's own and are not offered: an aggregated window is never low latency.
import { concat } from "beeframe/base/Bytes"
import { all, type Gen } from "beeframe/gen/Gen"
import type { IndexedRendition, IndexedSegment } from "../Engine.ts"
import type { GrowingSource, LiveChannel, LiveWindow } from "../LiveSource.ts"

const JOINED = "\u0000joined:"

const groupsOf = (segments: ReadonlyArray<IndexedSegment>, joined: number): ReadonlyArray<IndexedSegment> => {
  const byNumber = new Map(segments.map((segment) => [segment.n, segment]))
  const groups = [...new Set(segments.map(({ n }) => Math.floor(n / joined)))]
  return groups.flatMap((g) => {
    const members = Array.from({ length: joined }, (_, at) => byNumber.get(g * joined + at))
    if (!members.every((member) => member !== undefined)) return []
    const [first] = members
    const period = JSON.stringify(first!.period ?? null)
    if (members.some((member, at) => JSON.stringify(member.period ?? null) !== period || (at > 0 && (member.discontinuity === true || member.gap === true)))) return []
    const group: IndexedSegment = { ...first!, n: g, duration: members.reduce((seconds, { duration }) => seconds + duration, 0) }
    const opened = first!.period
    if (opened?.init === undefined) return [group]
    return [{ ...group, period: { ...opened, init: Math.floor(opened.init / joined) } }]
  })
}

const membersOf = (g: number, joined: number) => Array.from({ length: joined }, (_, at) => g * joined + at)

const joinedChannel = (live: LiveChannel, joined: number): LiveChannel | undefined => {
  const renditions: Array<IndexedRendition> = live.index.renditions.map((rendition) => ({ ...rendition, segments: groupsOf(rendition.segments, joined) }))
  if (renditions.every(({ segments }) => segments.length === 0)) return undefined
  const media = new Set(renditions.map(({ id }) => id))
  const last = (n: number) => n * joined + joined - 1
  return {
    index: { ...live.index, renditions },
    edge: live.edge,
    target: Math.max(0, ...renditions.flatMap(({ segments }) => segments.map(({ duration }) => duration))),
    partTarget: 0,
    heardAt: live.heardAt,
    keyOf: (rendition, n) => {
      if (!media.has(rendition)) return live.keyOf(rendition, n)
      const keys = membersOf(n, joined).map((each) => live.keyOf(rendition, each))
      return keys.every((key) => key !== undefined) ? `${JOINED}${JSON.stringify(keys)}` : undefined
    },
    initKeyOf: (rendition, n) => live.initKeyOf(rendition, n === undefined || !media.has(rendition) ? n : last(n)),
    pushedAtOf: (rendition, n) => {
      if (!media.has(rendition)) return live.pushedAtOf(rendition, n)
      const pushed = membersOf(n, joined).map((each) => live.pushedAtOf(rendition, each))
      return pushed.every((at) => at !== undefined) ? Math.max(...pushed) : undefined
    },
    qualityOf: (rendition, n) => {
      if (!media.has(rendition)) return live.qualityOf(rendition, n)
      const stated = membersOf(n, joined).flatMap((each) => live.qualityOf(rendition, each) ?? [])
      return stated.length === 0 ? null : Math.min(...stated)
    },
    initPushedAtOf: (rendition, n) => live.initPushedAtOf(rendition, n === undefined || !media.has(rendition) ? n : last(n)),
    partialOf: () => undefined,
    partsOf: (rendition, n) => (media.has(rendition) ? [] : live.partsOf(rendition, n))
  }
}

const joinedWindow = (window: LiveWindow, joined: number): LiveWindow => ({
  revision: window.revision,
  passedThrough: window.passedThrough,
  listed: (listing) => {
    const live = window.listed(listing)
    return live === undefined ? undefined : joinedChannel(live, joined)
  }
})

/**
 * A live source served in segments of `joined` pushed segments each; `1` serves them as pushed.
 *
 * @internal
 */
export const joinedBy = <E>(source: GrowingSource<E>, joined: number): GrowingSource<E> => {
  if (joined <= 1) return source
  function* at(read: Gen<LiveWindow, E>): Gen<LiveWindow, E> {
    return joinedWindow(yield* read, joined)
  }
  function* bytesOf(key: string): Gen<Uint8Array | undefined, E> {
    if (!key.startsWith(JOINED)) return yield* source.bytesOf(key)
    const keys: ReadonlyArray<string> = JSON.parse(key.slice(JOINED.length))
    const parts = yield* all(keys.map((each) => source.bytesOf(each)), { concurrency: keys.length })
    return parts.every((part) => part !== undefined) ? concat(...parts) : undefined
  }
  return { ...source, window: () => at(source.window()), latestWindow: () => at(source.latestWindow()), bytesOf }
}
