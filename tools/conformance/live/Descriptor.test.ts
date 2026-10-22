import { assert, it } from "vitest"
import type { Receiver } from "beeframe/ingest/Ingest"
import type { LiveSource as Received, SegmentIndex as ReceivedIndex } from "beeframe/ingest/Live"
import type { SegmentIndex } from "beeframe/packager/Engine"
import type { LiveSource } from "beeframe/packager/LiveSource"

/**
 * One live source, described twice: the receiver declares it as interfaces because neither folder may import
 * the other. `Mismatch` walks both all the way down and names every path where they differ — a field on one
 * side only (but an optional field of the origin's the receiver never states), a field optional on one side only, a leaf type that differs, a union member of the receiver's
 * that matches none of the origin's — so it fails at typecheck rather than in a run.
 */
type Leaf = string | number | boolean | bigint | symbol | null | undefined | Uint8Array

type OptionalKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? K : never }[keyof T]

type Success<R> = R extends Promise<infer A> ? A : R

type Only<A, B, At extends string, Side extends string> = Exclude<A, B> extends infer K extends PropertyKey
  ? K extends string ? `${At}.${K}: ${Side}` : never
  : never

type FieldsMismatch<A, B, At extends string> =
  | Only<keyof A, keyof B, At, "only in ingest">
  | Only<Exclude<keyof B, OptionalKeys<B>>, keyof A, At, "only in packager">
  | Only<OptionalKeys<A>, OptionalKeys<B>, At, "optional in ingest only">
  | Only<OptionalKeys<B> & keyof A, OptionalKeys<A>, At, "optional in packager only">
  | { [K in keyof A & keyof B]-?: Mismatch<A[K], B[K], `${At}.${K & string}`> }[keyof A & keyof B]

type ParametersMismatch<P extends ReadonlyArray<unknown>, Q extends ReadonlyArray<unknown>, At extends string> =
  P["length"] extends Q["length"]
    ? { [I in keyof P & `${number}`]: I extends keyof Q ? Mismatch<Q[I], P[I], `${At}(${I})`> : never }[keyof P & `${number}`]
    : `${At}: takes a different number of arguments`

type MemberMismatch<A, B, At extends string> = A extends (...args: infer P) => infer R
  ? B extends (...args: infer Q) => infer S ? ParametersMismatch<P, Q, At> | Mismatch<Success<R>, Success<S>, `${At}()`> : `${At}: a function in ingest only`
  : A extends ReadonlyArray<infer X> ? B extends ReadonlyArray<infer Y> ? Mismatch<X, Y, `${At}[]`> : `${At}: an array in ingest only`
  : A extends ReadonlyMap<infer K, infer V> ? B extends ReadonlyMap<infer L, infer W> ? Mismatch<K, L, `${At}<key>`> | Mismatch<V, W, `${At}<value>`> : `${At}: a map in ingest only`
  : FieldsMismatch<A, B, At>

/** Each object member of the receiver's union mirrors some member of the origin's; the leaves are the same union. */
type Mismatch<A, B, At extends string> = [Extract<A, Leaf>] extends [Extract<B, Leaf>]
  ? [Extract<B, Leaf>] extends [Extract<A, Leaf>]
    ? Exclude<A, Leaf> extends infer O
      ? O extends unknown
        ? true extends (Exclude<B, Leaf> extends infer M ? M extends unknown ? [MemberMismatch<O, M, At>] extends [never] ? true : false : never : never)
          ? never
          : Exclude<B, Leaf> extends infer M ? M extends unknown ? MemberMismatch<O, M, At> : never : never
        : never
      : never
    : `${At}: its leaf types differ`
  : `${At}: its leaf types differ`

const exact: [Mismatch<Received, LiveSource, "LiveSource">] extends [never] ? true : Mismatch<Received, LiveSource, "LiveSource"> =
  true

/** Never called: it exists so a receiver whose live source the origin cannot take fails to compile. */
export const liveSourceOf = (ingest: Receiver, channel: string): LiveSource => ingest.liveSourceOf(channel)

const pushed: ReceivedIndex = {
  stream: "channel",
  renditions: [{
    id: "v0",
    kind: "video",
    trackId: 1,
    timescale: 90_000,
    init: { _tag: "InFile", begin: 0, end: 0 },
    codecs: "avc1.640028",
    bandwidth: 8192,
    width: 1280,
    height: 720,
    language: null,
    segments: [{ n: 0, start: 0, duration: 2, decodeTime: 0, location: { _tag: "InFile", begin: 0, end: 0 }, discontinuity: false }]
  }],
  events: [{ scheme: "urn:scte:scte35:2013:bin", id: 7, start: 4, duration: 30, message: "/DAg" }]
}

it("decodes a segment index shaped the way the ingest receiver builds one", () => {
  assert.isTrue(exact)
  const decoded: SegmentIndex = pushed
  assert.strictEqual(decoded.renditions[0]!.segments[0]!.duration, 2)
  assert.strictEqual(decoded.events?.[0]?.id, 7)
})
