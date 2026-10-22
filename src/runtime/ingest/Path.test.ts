import { assert, describe, it } from "vitest"
import { keyOf, pathOf } from "./Path.ts"

const PART_MAX = 255

describe("pathOf", () => {
  it("reads the channel, the track and what the object carries from its CMAF extension", () => {
    assert.deepStrictEqual(pathOf("ch1/v0/3.cmfv"), { channel: "ch1", track: "v0", file: "3.cmfv", kind: "video" })
    assert.deepStrictEqual(pathOf("/ch1/a0/init.cmfa"), { channel: "ch1", track: "a0", file: "init.cmfa", kind: "audio" })
    assert.strictEqual(pathOf("ch1/m0/1.cmfm")?.kind, "metadata")
    assert.strictEqual(pathOf("ch1/t0/1.cmft")?.kind, "text")
    assert.strictEqual(pathOf("ch1/v0/1.m4s")?.kind, "unknown")
  })

  it("keeps a deeper track path whole, and gives a channel's only track a name", () => {
    assert.strictEqual(pathOf("ch1/Streams/video-720/4.cmfv")?.track, "Streams/video-720")
    assert.deepStrictEqual(pathOf("ch1/1.cmfv"), { channel: "ch1", track: "main", file: "1.cmfv", kind: "video" })
  })

  it("refuses a path that would leave the channel, spelled plainly or as an escape", () => {
    for (const path of ["../secrets/1.cmfv", "ch1/../../1.cmfv", "ch1/%2e%2e/1.cmfv", "ch1/%2e%2e%2fout/1.cmfv", "ch1/v0%2f..%2f1.cmfv", "1.cmfv", "ch1", "", "/"]) {
      assert.isUndefined(pathOf(path), path)
    }
  })

  it("refuses a part that is still an escape once decoded, a query or fragment mark, or a control character", () => {
    for (const path of ["ch1/%252e%252e/1.cmfv", "ch1/a%3Fb/1.cmfv", "ch1/a%23b/1.cmfv", "ch1/a%0Ab/1.cmfv", "ch1/a%257b/1.cmfv", `ch1/${"a".repeat(PART_MAX + 1)}/1.cmfv`]) {
      assert.isUndefined(pathOf(path), path)
    }
    assert.isDefined(pathOf(`ch1/${"a".repeat(PART_MAX)}/1.cmfv`))
  })

  it("does not let two spellings of a path share a store key", () => {
    assert.isUndefined(pathOf("c/Streams(b.cmfv)/x/y"))
    assert.strictEqual(keyOf(pathOf("c/b/x/y")!), "c/b/x/y")
    assert.strictEqual(keyOf(pathOf("c/Streams(b.cmfv)/x")!), "c/b/x")
  })

  it("puts every object under its channel and its track", () => {
    assert.strictEqual(keyOf(pathOf("ch1/v0/3.cmfv")!), "ch1/v0/3.cmfv")
    assert.strictEqual(keyOf(pathOf("ch%31/v0/3.cmfv")!), "ch1/v0/3.cmfv")
  })

  /**
   * Taken off the wire from an AWS Elemental MediaLive CMAF Ingest output group: the extension that
   * says what a track carries sits inside `Streams(…)`, so reading the file alone leaves every track
   * unknown, and a window of unknown tracks offers a player nothing.
   */
  describe("the spelling MediaLive pushes", () => {
    it("reads the track and what it carries from inside Streams(…), not from the object name", () => {
      assert.deepStrictEqual(pathOf("/cmaf/pipeline0/Streams(_720p_h264_sdr_25fps.cmfv)/Segment(1789983527)"), {
        channel: "pipeline0",
        track: "_720p_h264_sdr_25fps",
        file: "Segment(1789983527)",
        kind: "video"
      })
      assert.deepStrictEqual(pathOf("/cmaf/pipeline0/Streams(_mis.cmfa)/InitializationSegment"), {
        channel: "pipeline0",
        track: "_mis",
        file: "InitializationSegment",
        kind: "audio"
      })
    })

    it("calls the timed-metadata tracks metadata, so they are received and never offered", () => {
      for (const track of ["id3", "scte"]) {
        assert.strictEqual(pathOf(`/cmaf/pipeline1/Streams(${track}.cmfm)/Segment(1789983835)`)?.kind, "metadata", track)
      }
    })

    // MediaLive sends arbitrary prefix segments, so a push's channel is the part before Streams(...); a read holds it to the channel it serves (pathUnder).
    it("takes the channel from the component before the track, whatever the endpoint's own prefix is", () => {
      assert.strictEqual(pathOf("/in/v1/group-a/1/news-01/Streams(v.cmfv)/Segment(9)")?.channel, "news-01")
      assert.strictEqual(pathOf("/cmaf/pipeline0/Streams(v.cmfv)/Segment(9)")?.channel, "pipeline0")
      assert.strictEqual(pathOf("a/b/Streams(v0.cmfv)/0.m4s")?.channel, "b")
    })

    it("keeps a bare Streams path part as a track name, since only the parenthesised form is the dialect", () => {
      assert.strictEqual(pathOf("ch1/Streams/video-720/4.cmfv")?.track, "Streams/video-720")
    })

    it("refuses a track name that would leave its channel, however it is spelled inside the parentheses", () => {
      for (const path of ["ch1/Streams(%2e%2e.cmfv)/Segment(1)", "ch1/Streams(%2e%2e)/Segment(1)"]) {
        assert.isUndefined(pathOf(path), path)
      }
    })

    /** Not the dialect, so read as `<channel>/<file>`: an odd channel name, but inside the store like any other. */
    it("leaves a path with nothing before the track to the plain spelling, which keeps it in a channel", () => {
      const parsed = pathOf("Streams(v.cmfv)/Segment(1)")
      assert.strictEqual(parsed?.channel, "Streams(v.cmfv)")
      assert.strictEqual(keyOf(parsed!), "Streams(v.cmfv)/main/Segment(1)")
    })
  })
})
