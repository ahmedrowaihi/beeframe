import { TaggedError } from "beeframe/gen/Gen"

/** The pushed path is not an object name this receiver takes, or would put a key outside its channel. */
export class BadIngestPath extends TaggedError("BadIngestPath")<{ readonly error: string }> {}

/** A segment already pushed came back with different bytes: a part a player was told to fetch would move. */
export class PartialSegmentRewritten extends TaggedError("PartialSegmentRewritten")<{ readonly error: string }> {}

/** A media segment arrived for a track whose initialization segment has not: nothing can be read from it until the init states the codec and timescale. */
export class SegmentBeforeInit extends TaggedError("SegmentBeforeInit")<{ readonly error: string }> {}

/** Bytes that claim to be CMAF and are wrong for it: a truncated box, a fragment naming a track its init does not describe. */
export class MalformedPush extends TaggedError("MalformedPush")<{ readonly error: string }> {}

/** A push is larger than `objectBytes`, which a receiver holds one object to. */
export class ObjectTooLarge extends TaggedError("ObjectTooLarge")<{ readonly error: string }> {}

/** Bytes this receiver does not take: neither fragmented CMAF, nor an HLS segment it re-packages, nor an object it passes through. */
export class UnsupportedMedia extends TaggedError("UnsupportedMedia")<{ readonly error: string }> {}

/** A `DELETE` named an HLS object the receiver does not hold. */
export class ObjectNotFound extends TaggedError("ObjectNotFound")<{ readonly error: string }> {}

export class IngestFailed extends TaggedError("IngestFailed")<{ readonly error: string }> {}
