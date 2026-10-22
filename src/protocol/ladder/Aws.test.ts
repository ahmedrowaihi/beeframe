import { assert, describe, expect, it } from "vitest"
import { errorOf, valueOf } from "beeframe/gen/Testing"
import { AWS_FILTER_PARAM, awsManifestFilter, queryOf, specOf } from "./Aws.ts"
import { FilterError } from "./Ladder.ts"

const INT_MAX = 2_147_483_647

describe("the aws.manifestfilter grammar", () => {
  it("reads ranges, lists and the whole query, case-insensitively", () => {
    expect(valueOf(specOf("video_height:0-360;audio_channels:1-2"))).toEqual({ height: [[0, 360]], channels: [[1, 2]] })
    expect(valueOf(specOf("AUDIO_LANGUAGE:fr,en-US,DE"))).toEqual({ audioLanguages: ["fr", "en-us", "de"] })
    expect(valueOf(specOf("video_codec:H265;video_framerate:23.976-30"))).toEqual({ videoCodecs: ["h265"], framerate: [[23.976, 30]] })
    expect(valueOf(specOf(""))).toEqual({})
    expect(valueOf(specOf("   "))).toEqual({})
  })

  it("takes a bound up to INT_MAX and refuses one above it", () => {
    expect(valueOf(specOf(`audio_sample_rate:0-${INT_MAX}`))).toEqual({ sampleRate: [[0, INT_MAX]] })
    const failure = errorOf(specOf(`audio_sample_rate:0-${INT_MAX + 1}`))
    expect(failure._tag).toBe("FilterError")
    expect(failure.error).toContain(String(INT_MAX))
  })

  it("refuses a malformed range, a malformed query, an unknown key, a duplicate key and an over-long query", () => {
    const refusal = (query: string) => errorOf(specOf(query)).error
    expect(refusal("audio_sample_rate:300-0")).toContain("minimum is above its maximum")
    expect(refusal("audio_sample_rate:is:0-44100")).toContain("not one name and one value")
    expect(refusal("video_height:tall")).toContain("whole-number value or range")
    expect(refusal("video_height:240-360,")).toContain("whole-number value or range")
    expect(refusal("video_height:240-360,800-700")).toContain("minimum is above its maximum")
    expect(refusal("donut_type:rhododendron")).toContain("not a filter parameter")
    expect(refusal("audio_sample_rate:0-48000;audio_sample_rate:0-48000")).toContain("more than once")
    expect(refusal(`audio_language:${"a".repeat(1024)}`)).toContain("1024")
    expect(refusal("video_codec:h266")).toContain("h264, h265")
    expect(refusal("trickplay_type:keyframe")).toContain("iframe, image, none")
    expect(refusal("trickplay_height:tall")).toContain("whole-number value or range")
  })

  it("reads several ranges and single values on a range axis, as MediaPackage's video_height:240-360,720-1080,1440", () => {
    expect(valueOf(specOf("video_height:240-360,720-1080,1440,2160"))).toEqual({ height: [[240, 360], [720, 1080], [1440, 1440], [2160, 2160]] })
    expect(valueOf(specOf("audio_sample_rate:48000"))).toEqual({ sampleRate: [[48000, 48000]] })
    expect(valueOf(specOf("video_framerate:29.97,50-60"))).toEqual({ framerate: [[29.97, 29.97], [50, 60]] })
  })

  it("writes several ranges back sorted, each once, a single value as itself, and reads its own query back", () => {
    const query = queryOf(valueOf(specOf("video_height:2160,720-1080,240-360,2160;audio_sample_rate:48000")))
    expect(query).toBe("video_height:240-360,720-1080,2160;audio_sample_rate:48000")
    expect(queryOf(valueOf(specOf(query)))).toBe(query)
  })

  it("reads trickplay_type and trickplay_height, and writes them back", () => {
    const spec = valueOf(specOf("trickplay_type:IFrame,image;trickplay_height:200-1200"))
    expect(spec).toEqual({ trickplayTypes: ["iframe", "image"], trickplayHeight: [[200, 1200]] })
    expect(queryOf(spec)).toBe("trickplay_type:iframe,image;trickplay_height:200-1200")
  })
})

describe("awsManifestFilter", () => {
  const ruled = (query: string) => awsManifestFilter(new Request(`https://origin.example/s/master.m3u8${query}`))

  it("reads the query parameter, and states no filter when it is absent or empty", () => {
    expect(ruled(`?${AWS_FILTER_PARAM}=video_height:0-360`)).toEqual({ height: [[0, 360]] })
    assert.isUndefined(ruled(""))
    assert.isUndefined(ruled(`?${AWS_FILTER_PARAM}=`))
  })

  it("refuses a malformed query and one given twice", () => {
    assert.instanceOf(ruled(`?${AWS_FILTER_PARAM}=donut:1`), FilterError)
    const twice = ruled(`?${AWS_FILTER_PARAM}=video_height:0-360&${AWS_FILTER_PARAM}=video_height:0-720`)
    assert.include(twice instanceof FilterError ? twice.error : "", "more than once")
  })
})
