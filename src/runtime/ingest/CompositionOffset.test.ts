import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { getSegmentCompositionOffset, iterateIsobmffBoxes } from "mediabunny"

/**
 * A contract test on the fork, not on us. `getSegmentCompositionOffset` is what puts a channel's segments
 * and a VOD stream's on one timeline, and reading it wrong is an 80 ms error no test of ours would otherwise
 * see — it is served, it plays, and only a seek or a wall clock is out.
 *
 * It is here because the path below cannot be reached by any fixture in this repo. Every one of ours
 * states its sample durations in the `tfhd`; a packager may state them in none of the places a fragment
 * carries them, leaving only `moov`'s `trex`, and a reader that misses that reads every sample as
 * decoding at the same instant and collapses to zero. The arrangement is built here from bytes of the
 * right shape, which is the only way to test it without a fixture we do not have.
 */
const bytesOf = (file: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", file)))

/** 1024 of 12800 ticks: what this fragment's earliest sample waits before it is shown. */
const WAITS = 1024

const payloadOf = (bytes: Uint8Array, type: string, within: ReadonlyArray<string>): number => {
  const walk = (from: number, to: number): number | undefined => {
    for (const box of iterateIsobmffBoxes(bytes, from, to)) {
      if (box.type === type) return box.start + box.headerSize
      if (within.includes(box.type)) {
        const found = walk(box.start + box.headerSize, box.start + box.size)
        if (found !== undefined) return found
      }
    }
    return undefined
  }
  const found = walk(0, bytes.byteLength)
  if (found === undefined) throw new Error(`no ${type} in these bytes`)
  return found
}

/** The same fragment with its `tfhd` no longer claiming a default duration. */
const withoutDefaults = (fragment: Uint8Array) => {
  const quiet = new Uint8Array(fragment)
  const view = new DataView(quiet.buffer, quiet.byteOffset, quiet.byteLength)
  const tfhd = payloadOf(quiet, "tfhd", ["moof", "traf"])
  const flags = ((view.getUint8(tfhd + 1) << 16) | (view.getUint8(tfhd + 2) << 8) | view.getUint8(tfhd + 3)) & ~0x8
  view.setUint8(tfhd + 1, (flags >> 16) & 0xff)
  view.setUint8(tfhd + 2, (flags >> 8) & 0xff)
  view.setUint8(tfhd + 3, flags & 0xff)
  return quiet
}

/** The same init with its `trex` stating the durations the fragment no longer does. */
const statingDefaults = (init: Uint8Array, ticks: number) => {
  const stated = new Uint8Array(init)
  new DataView(stated.buffer, stated.byteOffset, stated.byteLength).setUint32(payloadOf(stated, "trex", ["moov", "mvex"]) + 12, ticks)
  return stated
}

describe("how long a pushed fragment's earliest sample waits", () => {
  const fragment = bytesOf("v0-1.cmfv")
  const init = bytesOf("v0-init.cmfv")

  it("is read from the fragment where it states its own durations", () => {
    assert.strictEqual(getSegmentCompositionOffset(fragment, init), WAITS)
  })

  /**
   * An Interface-1 publisher PUTs an init under one key and a segment under another, so the two are
   * never adjacent in memory — which is why the init is passed rather than found by walking backwards.
   */
  it("is read from the init's trex where the fragment states none, and the two are separate objects", () => {
    const quiet = withoutDefaults(fragment)
    assert.strictEqual(getSegmentCompositionOffset(quiet, init), 0, "our own init states 0 there, since it states the real default in the tfhd")
    assert.strictEqual(getSegmentCompositionOffset(quiet, statingDefaults(init, 512)), WAITS)
  })

  it("collapses to zero when neither states them, which is all it can honestly say", () => {
    assert.strictEqual(getSegmentCompositionOffset(withoutDefaults(fragment), undefined), 0)
  })
})
