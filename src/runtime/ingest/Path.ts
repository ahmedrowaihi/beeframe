import { decodedUri } from "beeframe/base/Uri"
/** What a pushed object's name says it carries, from the CMAF extension the ingest spec names it by. */
export type ObjectKind = "video" | "audio" | "text" | "metadata" | "unknown"

/** The track a two-part path `<channel>/<file>` pushes: the channel's only one. */
export const DEFAULT_TRACK = "main"

/** One pushed object, as `<channel>/<track>/<file>`; a two-part path pushes `DEFAULT_TRACK`. */
export interface IngestPath {
  readonly channel: string
  readonly track: string
  readonly file: string
  readonly kind: ObjectKind
}

const KIND = new Map<string, ObjectKind>([["cmfv", "video"], ["cmfa", "audio"], ["cmft", "text"], ["cmfm", "metadata"]])


/** The longest a path part may be once decoded, which is what a file name allows. */
export const PART_MAX = 255

/**
 * A part that is empty, a traversal, too long, or carries a separator, a left-over escape (`%252e` decodes
 * to `%2e`), a query or fragment mark or a control character would put a key outside the channel.
 */
const inside = (part: string): boolean =>
  part !== "" && part !== "." && part !== ".." && part.length <= PART_MAX && !/[/\\%?#]/.test(part) && !Array.from(part).some(controlled)

const controlled = (character: string) => {
  const code = character.charCodeAt(0)
  return code < 0x20 || (code >= 0x7f && code <= 0x9f)
}

const kindOfName = (name: string): ObjectKind => KIND.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase()) ?? "unknown"

/** `Streams(<name>.<ext>)`, how MediaLive names a track: the extension is inside the parentheses, not on the object. */
const STREAMS = /^Streams\((.+)\)$/

/** Whether a path ends at a MediaLive track, `…/<channel>/Streams(<track>.<ext>)`, naming no object: a whole track down one request. */
export const namesTrack = (path: string): boolean => {
  const parts = path.split("/")
  return parts.length > 1 && STREAMS.test(parts.at(-1)!)
}

/**
 * The channel, track and file an Interface-1 `PUT` names. Percent escapes resolve first, so `%2e%2e`
 * cannot escape the store root. Two spellings: `<channel>/<track>/<file>`, and MediaLive's
 * `…/<channel>/Streams(<track>.<ext>)/<file>`, whose name inside the parentheses is held to what a
 * path part may be.
 */
export const pathOf = (path: string): IngestPath | undefined => {
  const parts = path.split(/[?#]/)[0]!.split("/").filter((part) => part !== "")
  if (parts.length < 2) return undefined
  const clean: Array<string> = []
  for (const part of parts) {
    const resolved = decodedUri(part)
    if (resolved === undefined || !inside(resolved)) return undefined
    clean.push(resolved)
  }

  const at = clean.findIndex((part) => STREAMS.test(part))
  if (at > 0 && at < clean.length - 1) {
    if (at + 2 !== clean.length) return undefined
    const named = STREAMS.exec(clean[at]!)![1]!
    const dot = named.lastIndexOf(".")
    const track = dot > 0 ? named.slice(0, dot) : named
    if (!inside(track)) return undefined
    return { channel: clean[at - 1]!, track, file: clean[at + 1]!, kind: kindOfName(named) }
  }

  const file = clean.at(-1)!
  return {
    channel: clean[0]!,
    track: clean.length > 2 ? clean.slice(1, -1).join("/") : DEFAULT_TRACK,
    file,
    kind: kindOfName(file)
  }
}

/** The store key `<channel>/<track>/<file>`; a caller that already decided the channel must confirm the parse agrees. */
export const keyOf = (path: IngestPath): string => `${path.channel}/${path.track}/${path.file}`
