import { describe, expect, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { valueOf } from "beeframe/gen/Testing"
import { ScenarioSpec } from "../media/Spec.ts"
import { formatOfFile, linked, playedOf, playPathOf, shown } from "./Domain.ts"
import { specOf } from "./Share.ts"

describe("linked", () => {
  it("builds every URL of a run under the base", () => {
    expect(linked("http://h:1", { id: "run_x", scenarioId: "sc_x", createdAt: 0 }).playback).toEqual({
      hls: "http://h:1/play/run_x/master.m3u8",
      dash: "http://h:1/play/run_x/master.mpd",
      events: "http://h:1/v1/runs/run_x/events",
      watch: "http://h:1/runs/run_x",
      play: "http://h:1/runs/run_x/play"
    })
  })

  it("reads a play path back into its run and file", () => {
    expect(playedOf(playPathOf("run_x", "~ad/0.1/0/a.m4s"))).toEqual({ runId: "run_x", file: "~ad/0.1/0/a.m4s" })
    expect(playedOf("/v1/runs/run_x")).toBeNull()
  })
})

describe("shown", () => {
  it("replaces proxy header values and URL credentials in what is shown", () => {
    const spec = decodeOrThrow(ScenarioSpec, { stream: { kind: "proxy", url: "https://cdn.example/a.m3u8", headers: { authorization: "Bearer one" } } })
    expect(shown({ id: "sc_x", name: "", spec, format: "hls", refused: null, clips: [], createdAt: 0 }).spec.stream).toEqual({ kind: "proxy", url: "https://cdn.example/a.m3u8", headers: { authorization: "…" } })
    expect(spec.stream).toMatchObject({ headers: { authorization: "Bearer one" } })
  })
})

describe("a proxy URL's query", () => {
  const spec = decodeOrThrow(ScenarioSpec, { stream: { kind: "proxy", url: "https://cdn.example/a.m3u8?X-Amz-Signature=abc&Key-Pair-Id=k#t", headers: {} } })
  const scenario = { id: "sc_x", name: "", spec, format: "hls" as const, refused: null, clips: [], createdAt: 0 }

  it("keeps parameter names and replaces values, in what is shown and in the share line", () => {
    expect(shown(scenario).spec.stream).toMatchObject({ url: "https://cdn.example/a.m3u8?X-Amz-Signature=…&Key-Pair-Id=…#t" })
    expect(valueOf(specOf(shown(scenario).share)).stream).toMatchObject({ url: "https://cdn.example/a.m3u8?X-Amz-Signature=%E2%80%A6&Key-Pair-Id=%E2%80%A6#t" })
  })
})

describe("what a shared scenario carries", () => {
  const spec = decodeOrThrow(ScenarioSpec, {
    stream: { kind: "proxy", url: "https://reader:hunter2@cdn.example/a.m3u8", headers: { authorization: "Bearer secret-token" } }
  })
  const scenario = { id: "sc_x", name: "", spec, format: "hls" as const, refused: null, clips: [], createdAt: 0 }

  it("carries no credential the scenario was created with", () => {
    const decoded = JSON.stringify(valueOf(specOf(shown(scenario).share)))
    for (const secret of ["hunter2", "reader", "Bearer secret-token", "secret-token"]) {
      expect(decoded.includes(secret)).toBe(false)
    }
  })

  it("still carries the stream it points at, so the receiver supplies their own credentials", () => {
    expect(valueOf(specOf(shown(scenario).share)).stream).toMatchObject({
      kind: "proxy",
      url: "https://cdn.example/a.m3u8",
      headers: { authorization: "…" }
    })
  })
})

describe("formatOfFile", () => {
  it("names a playlist by its lowercase extension alone, as the run serves and its findings judge it", () => {
    expect([formatOfFile("v/index.m3u8"), formatOfFile("master.mpd"), formatOfFile("INDEX.M3U8"), formatOfFile("v/1.m4s")]).toEqual(["hls", "dash", null, null])
  })
})
