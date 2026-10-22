import { TaggedError } from "beeframe/gen/Gen"

/**
 * The pushed path is not an object name this receiver takes, or would put a key outside its channel.
 * `403`, which the DASH-IF Live Media Ingest protocol gives to an incorrect path as well as to a
 * refused one: a source reads the status, not our words, and resends on `4xx`.
 */
export class BadIngestPath extends TaggedError("BadIngestPath")<{ readonly error: string }> {}

/** A segment already pushed came back with different bytes: a part a player was told to fetch would move. */
export class PartialSegmentRewritten extends TaggedError("PartialSegmentRewritten")<{ readonly error: string }> {}

/**
 * A media segment arrived for a track whose initialization segment has not: nothing can be read from
 * it until the init states the codec and timescale. The protocol names `412` for exactly this, and a
 * source that sees it sends the init again.
 */
export class SegmentBeforeInit extends TaggedError("SegmentBeforeInit")<{ readonly error: string }> {}

/** Bytes that claim to be CMAF and are wrong for it: a truncated box, a fragment naming a track its init does not describe. */
export class MalformedPush extends TaggedError("MalformedPush")<{ readonly error: string }> {}

/** A push is larger than `objectBytes`, which a receiver holds one object to. `413`. */
export class ObjectTooLarge extends TaggedError("ObjectTooLarge")<{ readonly error: string }> {}

/** Bytes this receiver does not take — MPEG-TS, say, where it holds fragmented CMAF only. */
export class UnsupportedMedia extends TaggedError("UnsupportedMedia")<{ readonly error: string }> {}

/** A `DELETE` named an HLS object the receiver does not hold. `404`, as a WebDAV origin answers one. */
export class ObjectNotFound extends TaggedError("ObjectNotFound")<{ readonly error: string }> {}

export class IngestFailed extends TaggedError("IngestFailed")<{ readonly error: string }> {}
