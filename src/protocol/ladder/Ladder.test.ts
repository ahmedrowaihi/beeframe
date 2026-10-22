import { DOMParser } from "@xmldom/xmldom"
import { assert, describe, expect, it } from "vitest"
import { errorOf, valueOf } from "beeframe/gen/Testing"
import { type Manifest, parseManifest, serializeManifest } from "mediabunny"
import { map } from "beeframe/base/Result"
import { queryOf, specOf } from "./Aws.ts"
import { filter, filtered, intersectionOf, ladderOf } from "./Ladder.ts"

/**
 * The manifests are inlined rather than read from disk: `protocol/` packages do no I/O and
 * `Packages.test.ts` holds them to it, test files included. Each is a real document a player or a
 * packager produced, trimmed to nothing — what is here is what was captured.
 */
const SHAKA_MASTER = `#EXTM3U
## Generated with https://github.com/shaka-project/shaka-packager version v3.8.0-75b2faf-release

#EXT-X-INDEPENDENT-SEGMENTS

#EXT-X-MEDIA:TYPE=AUDIO,URI="stream_7.m3u8",GROUP-ID="aac",NAME="und",DEFAULT=NO,AUTOSELECT=YES,CHANNELS="2"
#EXT-X-MEDIA:TYPE=AUDIO,URI="stream_4.m3u8",GROUP-ID="opus",NAME="und",DEFAULT=NO,AUTOSELECT=YES,CHANNELS="2"
#EXT-X-MEDIA:TYPE=AUDIO,URI="stream_2.m3u8",GROUP-ID="ac3",NAME="und",DEFAULT=NO,AUTOSELECT=YES,CHANNELS="2"
#EXT-X-MEDIA:TYPE=AUDIO,URI="stream_8.m3u8",GROUP-ID="flac",NAME="und",DEFAULT=NO,AUTOSELECT=YES,CHANNELS="2"

#EXT-X-STREAM-INF:BANDWIDTH=4717459,AVERAGE-BANDWIDTH=2132710,CODECS="avc1.42c01f,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="aac",CLOSED-CAPTIONS=NONE
stream_1.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2558815,AVERAGE-BANDWIDTH=1132447,CODECS="avc1.42c01e,mp4a.40.2",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="aac",CLOSED-CAPTIONS=NONE
stream_3.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1355235,AVERAGE-BANDWIDTH=1157575,CODECS="vp09.00.31.08.01.02.02.02.00,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="aac",CLOSED-CAPTIONS=NONE
stream_11.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=759511,AVERAGE-BANDWIDTH=657909,CODECS="vp09.00.30.08.01.02.02.02.00,mp4a.40.2",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="aac",CLOSED-CAPTIONS=NONE
stream_10.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1414881,AVERAGE-BANDWIDTH=1119272,CODECS="hvc1.1.6.L93.b0,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="aac",CLOSED-CAPTIONS=NONE
stream_5.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=776245,AVERAGE-BANDWIDTH=637866,CODECS="hvc1.1.6.L90.b0,mp4a.40.2",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="aac",CLOSED-CAPTIONS=NONE
stream_6.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=857545,AVERAGE-BANDWIDTH=640981,CODECS="av01.0.05M.08,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="aac",CLOSED-CAPTIONS=NONE
stream_9.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=650591,AVERAGE-BANDWIDTH=487384,CODECS="av01.0.04M.08,mp4a.40.2",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="aac",CLOSED-CAPTIONS=NONE
stream_0.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=4775854,AVERAGE-BANDWIDTH=2194844,CODECS="avc1.42c01f,ac-3",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="ac3",CLOSED-CAPTIONS=NONE
stream_1.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2617210,AVERAGE-BANDWIDTH=1194581,CODECS="avc1.42c01e,ac-3",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="ac3",CLOSED-CAPTIONS=NONE
stream_3.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1413630,AVERAGE-BANDWIDTH=1219709,CODECS="vp09.00.31.08.01.02.02.02.00,ac-3",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="ac3",CLOSED-CAPTIONS=NONE
stream_11.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=817906,AVERAGE-BANDWIDTH=720043,CODECS="vp09.00.30.08.01.02.02.02.00,ac-3",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="ac3",CLOSED-CAPTIONS=NONE
stream_10.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1473276,AVERAGE-BANDWIDTH=1181406,CODECS="hvc1.1.6.L93.b0,ac-3",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="ac3",CLOSED-CAPTIONS=NONE
stream_5.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=834640,AVERAGE-BANDWIDTH=700000,CODECS="hvc1.1.6.L90.b0,ac-3",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="ac3",CLOSED-CAPTIONS=NONE
stream_6.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=915940,AVERAGE-BANDWIDTH=703115,CODECS="av01.0.05M.08,ac-3",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="ac3",CLOSED-CAPTIONS=NONE
stream_9.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=708986,AVERAGE-BANDWIDTH=549518,CODECS="av01.0.04M.08,ac-3",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="ac3",CLOSED-CAPTIONS=NONE
stream_0.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=6670265,AVERAGE-BANDWIDTH=3907184,CODECS="avc1.42c01f,flac",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="flac",CLOSED-CAPTIONS=NONE
stream_1.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4511621,AVERAGE-BANDWIDTH=2906921,CODECS="avc1.42c01e,flac",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="flac",CLOSED-CAPTIONS=NONE
stream_3.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3308041,AVERAGE-BANDWIDTH=2932049,CODECS="vp09.00.31.08.01.02.02.02.00,flac",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="flac",CLOSED-CAPTIONS=NONE
stream_11.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2712317,AVERAGE-BANDWIDTH=2432383,CODECS="vp09.00.30.08.01.02.02.02.00,flac",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="flac",CLOSED-CAPTIONS=NONE
stream_10.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3367687,AVERAGE-BANDWIDTH=2893746,CODECS="hvc1.1.6.L93.b0,flac",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="flac",CLOSED-CAPTIONS=NONE
stream_5.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2729051,AVERAGE-BANDWIDTH=2412340,CODECS="hvc1.1.6.L90.b0,flac",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="flac",CLOSED-CAPTIONS=NONE
stream_6.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2810351,AVERAGE-BANDWIDTH=2415455,CODECS="av01.0.05M.08,flac",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="flac",CLOSED-CAPTIONS=NONE
stream_9.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2603397,AVERAGE-BANDWIDTH=2261858,CODECS="av01.0.04M.08,flac",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="flac",CLOSED-CAPTIONS=NONE
stream_0.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=4682526,AVERAGE-BANDWIDTH=2082660,CODECS="avc1.42c01f,opus",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="opus",CLOSED-CAPTIONS=NONE
stream_1.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2523882,AVERAGE-BANDWIDTH=1082397,CODECS="avc1.42c01e,opus",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="opus",CLOSED-CAPTIONS=NONE
stream_3.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1320302,AVERAGE-BANDWIDTH=1107525,CODECS="vp09.00.31.08.01.02.02.02.00,opus",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="opus",CLOSED-CAPTIONS=NONE
stream_11.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=724578,AVERAGE-BANDWIDTH=607859,CODECS="vp09.00.30.08.01.02.02.02.00,opus",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="opus",CLOSED-CAPTIONS=NONE
stream_10.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1379948,AVERAGE-BANDWIDTH=1069222,CODECS="hvc1.1.6.L93.b0,opus",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="opus",CLOSED-CAPTIONS=NONE
stream_5.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=741312,AVERAGE-BANDWIDTH=587816,CODECS="hvc1.1.6.L90.b0,opus",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="opus",CLOSED-CAPTIONS=NONE
stream_6.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=822612,AVERAGE-BANDWIDTH=590931,CODECS="av01.0.05M.08,opus",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="opus",CLOSED-CAPTIONS=NONE
stream_9.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=615658,AVERAGE-BANDWIDTH=437334,CODECS="av01.0.04M.08,opus",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="opus",CLOSED-CAPTIONS=NONE
stream_0.m3u8
`

const USP_MASTER = `#EXTM3U
#EXT-X-VERSION:6
## Created with Unified Streaming Platform (version=1.15.13-32113)

# AUDIO groups
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aacl-64",LANGUAGE="en",NAME="English",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="1",URI="scte35-audio_eng=64000.m3u8?hls_fmp4"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aacl-128",LANGUAGE="en",NAME="English",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="1",URI="scte35-audio_eng=128000.m3u8?hls_fmp4"

# variants
#EXT-X-STREAM-INF:BANDWIDTH=658000,AVERAGE-BANDWIDTH=598000,CODECS="mp4a.40.2,avc1.42C01F",RESOLUTION=1280x720,FRAME-RATE=25,AUDIO="audio-aacl-64",CLOSED-CAPTIONS=NONE
scte35-video=500000.m3u8?hls_fmp4
#EXT-X-STREAM-INF:BANDWIDTH=1316000,AVERAGE-BANDWIDTH=1196000,CODECS="mp4a.40.2,avc1.42C01F",RESOLUTION=1280x720,FRAME-RATE=25,AUDIO="audio-aacl-128",CLOSED-CAPTIONS=NONE
scte35-video=1000000.m3u8?hls_fmp4

# keyframes
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=73000,CODECS="avc1.42C01F",RESOLUTION=1280x720,URI="keyframes/scte35-video=500000.m3u8?hls_fmp4"
`

const USP_SCTE35 = `<?xml version="1.0" encoding="utf-8"?>
<!-- Created with Unified Streaming Platform (version=1.15.13-32113) -->
<MPD
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns="urn:mpeg:dash:schema:mpd:2011"
  xsi:schemaLocation="urn:mpeg:dash:schema:mpd:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
  type="dynamic"
  availabilityStartTime="1970-01-01T00:00:00Z"
  publishTime="2026-09-14T22:05:49.015781Z"
  minimumUpdatePeriod="PT2S"
  timeShiftBufferDepth="PT10M"
  maxSegmentDuration="PT3S"
  minBufferTime="PT10S"
  profiles="urn:mpeg:dash:profile:isoff-live:2011,urn:com:dashif:dash264">
  <Period
    id="1"
    start="PT0S">
    <BaseURL>dash/</BaseURL>
    <EventStream
      schemeIdUri="urn:scte:scte35:2014:xml+bin"
      timescale="1000">
      <!-- 2026-09-14T21:56:09.600000Z - 2026-09-14T21:56:48Z -->
      <Event
        presentationTime="1789422969600"
        duration="38400"
        id="14793510">
        <Signal
          xmlns="http://www.scte.org/schemas/35/2016">
          <Binary>/DAgAAAAAAAAAP/wDwUA4bsmf//+ADS8AMAAAAAAAORhJCQ=</Binary>
        </Signal>
      </Event>
    </EventStream>
    <AdaptationSet
      id="1"
      group="1"
      contentType="audio"
      lang="en"
      minBandwidth="64000"
      maxBandwidth="128000"
      segmentAlignment="true"
      audioSamplingRate="48000"
      mimeType="audio/mp4"
      codecs="mp4a.40.2"
      startWithSAP="1">
      <AudioChannelConfiguration
        schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011"
        value="1" />
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main" />
      <SegmentTemplate
        timescale="48000"
        startNumber="931991117"
        initialization="scte35-$RepresentationID$.dash"
        media="scte35-$RepresentationID$-$Time$.dash">
        <!-- 2026-09-14T21:55:42.720000Z / 1789422942 - 2026-09-14T22:05:43.680000Z -->
        <SegmentTimeline>
          <S t="85892301250560" d="92160" r="312" />
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation
        id="audio_eng=64000"
        bandwidth="64000">
      </Representation>
      <Representation
        id="audio_eng=128000"
        bandwidth="128000">
      </Representation>
    </AdaptationSet>
    <AdaptationSet
      id="2"
      group="2"
      contentType="video"
      par="16:9"
      minBandwidth="500000"
      maxBandwidth="1000000"
      segmentAlignment="true"
      width="1280"
      height="720"
      sar="1:1"
      frameRate="25"
      mimeType="video/mp4"
      codecs="avc1.42C01F"
      startWithSAP="1">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main" />
      <SegmentTemplate
        timescale="600"
        startNumber="931991117"
        initialization="scte35-$RepresentationID$.dash"
        media="scte35-$RepresentationID$-$Time$.dash">
        <!-- 2026-09-14T21:55:42.720000Z / 1789422942 - 2026-09-14T22:05:43.680000Z -->
        <SegmentTimeline>
          <S t="1073653765632" d="1152" r="312" />
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation
        id="video=500000"
        bandwidth="500000"
        scanType="progressive">
      </Representation>
      <Representation
        id="video=1000000"
        bandwidth="1000000"
        scanType="progressive">
      </Representation>
    </AdaptationSet>
  </Period>
  <UTCTiming
    schemeIdUri="urn:mpeg:dash:utc:http-iso:2014"
    value="https://time.akamai.com/?iso" />
</MPD>
`

const LIVESIM_NUMBER = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="urn:mpeg:dash:schema:mpd:2011 DASH-MPD.xsd" profiles="urn:mpeg:dash:profile:isoff-live:2011,http://dashif.org/guidelines/dash-if-simple" type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" publishTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT2S" minBufferTime="PT2S" timeShiftBufferDepth="PT1M" maxSegmentDuration="PT2S">
  <ProgramInformation moreInformationURL="https://github.com/dash-Industry-Forum/livesim-content">
    <Title>Basic MPD with 640x480@30 video at 300kbp and 48kbps audio</Title>
    <Source>VoD source for DASH-IF livesim2</Source>
  </ProgramInformation>
  <Period id="P0" start="PT0S">
    <AdaptationSet lang="en" contentType="audio" segmentAlignment="true" mimeType="audio/mp4" startWithSAP="1">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"></Role>
      <SegmentTemplate media="$RepresentationID$/$Number$.m4s" initialization="$RepresentationID$/init.mp4" duration="2" startNumber="0"></SegmentTemplate>
      <Representation id="A48" bandwidth="48000" audioSamplingRate="48000" codecs="mp4a.40.2">
        <AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2"></AudioChannelConfiguration>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="video" par="16:9" minWidth="640" maxWidth="640" minHeight="360" maxHeight="360" maxFrameRate="60/2" segmentAlignment="true" mimeType="video/mp4" startWithSAP="1">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"></Role>
      <SegmentTemplate media="$RepresentationID$/$Number$.m4s" initialization="$RepresentationID$/init.mp4" duration="2" startNumber="0"></SegmentTemplate>
      <Representation id="V300" bandwidth="300000" width="640" height="360" sar="1:1" frameRate="60/2" codecs="avc1.64001e"></Representation>
    </AdaptationSet>
  </Period>
  <UTCTiming schemeIdUri="urn:mpeg:dash:utc:http-xsdate:2014" value="https://time.akamai.com/?iso&amp;ms"></UTCTiming>
</MPD>`

const FIXTURES = {
  "shaka-master.m3u8": SHAKA_MASTER,
  "usp-master.m3u8": USP_MASTER,
  "usp-scte35.mpd": USP_SCTE35,
  "livesim-number.mpd": LIVESIM_NUMBER,
}

const parsed = (name: keyof typeof FIXTURES) => parseManifest(FIXTURES[name], { domParser: DOMParser })

const filterOf = (query: string) => map(specOf(query), filter)

const byQuery = (manifest: Manifest, query: string) => {
  const transforms = filterOf(query)
  return transforms.ok ? filtered(manifest, transforms.value) : transforms
}

const served = (manifest: Manifest, query: string) => serializeManifest(valueOf(byQuery(manifest, query)))

const filterErrorOf = (manifest: Manifest, query: string) => errorOf(byQuery(manifest, query))

const heights = (master: string) => [...master.matchAll(/RESOLUTION=\d+x(\d+)/g)].map(([, height]) => Number(height))

const representations = (mpd: string) => [...mpd.matchAll(/<Representation[^>]*\bid="([^"]+)"/g)].map(([, id]) => id!)

describe("holding one filter to another", () => {
  const spec = (query: string) => valueOf(specOf(query))
  const both = (a: string, b: string) => {
    const kept = intersectionOf(spec(a), spec(b))
    return kept === undefined ? undefined : queryOf(kept)
  }

  it("narrows each axis to where the two overlap and keeps an axis only one of them names", () => {
    expect(both("video_height:0-1080;audio_language:en,fr", "video_height:0-720;audio_language:fr,de")).toBe("video_height:0-720;audio_language:fr")
    expect(both("video_codec:h264", "video_height:0-720")).toBe("video_height:0-720;video_codec:h264")
    expect(both("", "video_framerate:0-30.5")).toBe("video_framerate:0-30.5")
  })

  it("intersects several ranges range by range, and keeps a single value inside the other's ranges", () => {
    expect(both("video_height:240-360,720-1080", "video_height:300-800")).toBe("video_height:300-360,720-800")
    expect(both("audio_sample_rate:44100,48000", "audio_sample_rate:0-46000")).toBe("audio_sample_rate:44100")
    expect(both("video_height:240-360,1080", "video_height:400-720")).toBeUndefined()
  })

  it("has no intersection when an axis does not overlap", () => {
    expect(both("video_height:1080-2160", "video_height:0-720")).toBeUndefined()
    expect(both("video_codec:h265", "video_codec:h264")).toBeUndefined()
  })

  it("writes one query for one filter, whatever order it was requested in", () => {
    expect(queryOf(spec("audio_language:FR,en;video_height:0-720"))).toBe(queryOf(spec("video_height:0-720;audio_language:en,fr")))
    const every = "video_height:0-720;video_bitrate:0-5000000;video_framerate:0-30;audio_bitrate:0-128000;audio_channels:1-2;audio_sample_rate:0-48000;" +
      "audio_language:en;subtitle_language:ar;video_codec:h264;audio_codec:aacl;video_dynamic_range:sdr"
    expect(queryOf(spec(every))).toBe(every)
    for (const query of ["video_height:0-720;video_bitrate:0-5000000;audio_codec:aacl,ec-3", "video_dynamic_range:sdr;subtitle_language:ar"]) {
      expect(spec(queryOf(spec(query)))).toEqual(spec(query))
    }
  })
})

describe("filtering a real HLS ladder", () => {
  const master = () => parsed("shaka-master.m3u8")

  it("drops exactly the variants above a height, and keeps every audio rendition", () => {
    const before = serializeManifest(master())
    expect(new Set(heights(before))).toEqual(new Set([720, 480]))
    const after = served(master(), "video_height:0-480")
    expect(new Set(heights(after))).toEqual(new Set([480]))
    expect(heights(after)).toHaveLength(heights(before).filter((height) => height === 480).length)
    expect(after.match(/#EXT-X-MEDIA:/g)).toHaveLength(before.match(/#EXT-X-MEDIA:/g)!.length)
  })

  it("keeps the variants in any of several height ranges or at a single height, and drops those between", () => {
    expect(new Set(heights(served(master(), "video_height:0-100,700-800")))).toEqual(new Set([720]))
    expect(new Set(heights(served(master(), "video_height:480,720")))).toEqual(new Set([720, 480]))
    expect(new Set(heights(served(master(), "video_height:480")))).toEqual(new Set([480]))
  })

  it("keeps a frame rate within MediaPackage's 0.0005 of a single value, as 30000/1001 is of 29.97", () => {
    const mpd = () => parseManifest(`<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period id="0" start="PT0S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="ntsc" bandwidth="1000" width="640" height="360" frameRate="30000/1001" codecs="avc1.64001e"><SegmentTemplate media="a/$Number$.m4s" duration="2"/></Representation>
      <Representation id="pal" bandwidth="1000" width="640" height="360" frameRate="25" codecs="avc1.64001e"><SegmentTemplate media="b/$Number$.m4s" duration="2"/></Representation>
    </AdaptationSet>
  </Period>
</MPD>`, { domParser: DOMParser })
    expect(representations(served(mpd(), "video_framerate:29.97"))).toEqual(["ntsc"])
    expect(representations(served(mpd(), "video_framerate:29.97,25"))).toEqual(["ntsc", "pal"])
    expect(filterErrorOf(mpd(), "video_framerate:29.969").error).toContain("no rendition")
  })

  it("keeps only the variants of a video codec, audio renditions included", () => {
    const after = served(master(), "video_codec:h265")
    expect([...after.matchAll(/CODECS="([^"]+)"/g)].every(([, codecs]) => /hvc1/.test(codecs!))).toBe(true)
    expect(after).not.toContain("avc1")
    expect(after).toContain("#EXT-X-MEDIA:TYPE=AUDIO")
  })

  it("drops an audio group by channel count and clears the variants' dangling reference to it", () => {
    const after = served(master(), "audio_channels:6-8")
    expect(after).not.toContain("#EXT-X-MEDIA:TYPE=AUDIO")
    expect(after).not.toContain('AUDIO="aac"')
    expect(after).toContain("#EXT-X-STREAM-INF")
  })

  it("drops a subtitle rendition by language and leaves another", () => {
    const withSubtitles = parseManifest([
      "#EXTM3U",
      `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="de",LANGUAGE="de",URI="de.m3u8"`,
      `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en",LANGUAGE="en",URI="en.m3u8"`,
      `#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360,SUBTITLES="subs"`,
      "v.m3u8",
      ""
    ].join("\n"))
    const after = served(withSubtitles, "subtitle_language:en")
    expect(after).toContain(`LANGUAGE="en"`)
    expect(after).not.toContain(`LANGUAGE="de"`)
  })
})

describe("filtering a real MPD", () => {
  it("drops exactly the Representation above a bitrate", () => {
    expect(representations(serializeManifest(parsed("usp-scte35.mpd")))).toEqual(["audio_eng=64000", "audio_eng=128000", "video=500000", "video=1000000"])
    expect(representations(served(parsed("usp-scte35.mpd"), "video_bitrate:0-500000"))).toEqual(["audio_eng=64000", "audio_eng=128000", "video=500000"])
  })

  it("keeps a frame rate in range and drops one out of it", () => {
    expect(representations(served(parsed("usp-scte35.mpd"), "video_framerate:23.976-30"))).toContain("video=500000")
    expect(representations(served(parsed("usp-scte35.mpd"), "video_framerate:50-60")).some((id) => id.startsWith("video"))).toBe(false)
  })

  it("matches an audio language whatever its case, and drops one that does not match", () => {
    expect(representations(served(parsed("usp-scte35.mpd"), "audio_language:EN,fr"))).toContain("audio_eng=64000")
    expect(representations(served(parsed("usp-scte35.mpd"), "audio_language:fr")).some((id) => id.startsWith("audio"))).toBe(false)
  })

  it("filters on a sample rate the Representation states, and on one its AdaptationSet states for it", () => {
    expect(representations(served(parsed("livesim-number.mpd"), "audio_sample_rate:0-48000"))).toEqual(["A48", "V300"])
    expect(representations(served(parsed("livesim-number.mpd"), "audio_sample_rate:0-44100"))).toEqual(["V300"])
    expect(representations(served(parsed("usp-scte35.mpd"), "audio_sample_rate:0-48000"))).toContain("audio_eng=64000")
    expect(representations(served(parsed("usp-scte35.mpd"), "audio_sample_rate:0-44100"))).toEqual(["video=500000", "video=1000000"])
  })

  // Only bandwidth and codec are stated by both kinds, so only they can be weighed against the wrong one.
  it("weighs a video bound against video alone, so it never drops audio stating a codec or a bandwidth", () => {
    expect(representations(served(parsed("livesim-number.mpd"), "video_codec:h264"))).toEqual(["A48", "V300"])
    expect(representations(served(parsed("livesim-number.mpd"), "video_bitrate:100000-2000000"))).toEqual(["A48", "V300"])
  })

  it("weighs an audio bound against audio alone, so it never drops the video ladder", () => {
    expect(representations(served(parsed("livesim-number.mpd"), "audio_bitrate:0-128000"))).toEqual(["A48", "V300"])
    expect(representations(served(parsed("livesim-number.mpd"), "audio_codec:aacl"))).toEqual(["A48", "V300"])
  })

  const PROFILES = [
    `<?xml version="1.0"?>`,
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S" profiles="urn:mpeg:dash:profile:isoff-live:2011">`,
    ` <Period id="p0">`,
    `  <AdaptationSet contentType="audio" mimeType="audio/mp4">`,
    `   <Representation id="a-lc" codecs="mp4a.40.2" bandwidth="128000"/>`,
    `   <Representation id="a-he2" codecs="mp4a.40.29" bandwidth="64000"/>`,
    `  </AdaptationSet>`,
    `  <AdaptationSet contentType="video" mimeType="video/mp4">`,
    `   <Representation id="v" codecs="avc1.64001e" bandwidth="2000000" width="1920" height="1080"/>`,
    `  </AdaptationSet>`,
    ` </Period>`,
    `</MPD>`
  ].join("\n")

  it("tells AAC-LC from HE-AAC v2, whose codec string it is a prefix of", () => {
    const ladder = () => parseManifest(PROFILES, { domParser: DOMParser })
    expect(representations(serializeManifest(ladder()))).toEqual(["a-lc", "a-he2", "v"])
    expect(representations(served(ladder(), "audio_codec:aacl"))).toEqual(["a-lc", "v"])
    expect(representations(served(ladder(), "audio_codec:aach"))).toEqual(["a-he2", "v"])
  })

  it("caps a resolution through the typed API without a query string", () => {
    const capped = valueOf(filtered(parsed("livesim-number.mpd"), filter({ height: [[0, 360]] })))
    expect(representations(serializeManifest(capped))).toEqual(["A48", "V300"])
    const dropped = valueOf(filtered(parsed("livesim-number.mpd"), filter({ height: [[720, 2160]] })))
    expect(representations(serializeManifest(dropped))).toEqual(["A48"])
  })
})

describe("an empty result", () => {
  it("is refused rather than served as an empty manifest, on both formats", () => {
    expect(filterErrorOf(parsed("usp-scte35.mpd"), "video_height:0-100;audio_channels:9-32").error).toContain("no rendition")
    expect(filterErrorOf(parsed("shaka-master.m3u8"), "video_height:0-100;audio_channels:9-32").error).toContain("no rendition")
    expect(filterErrorOf(parsed("usp-scte35.mpd"), "video_height:0-100;audio_channels:9-32")._tag).toBe("FilterError")
  })

  it("counts what a player may choose between", () => {
    expect(filterErrorOf(parsed("livesim-number.mpd"), "video_height:0-100;audio_channels:9-32").offered).toBe(2)
    expect(filterErrorOf(parsed("usp-master.m3u8"), "video_height:0-100;audio_channels:9-32").offered).toBe(5)
  })
})

describe("a filter that leaves nothing", () => {
  const ALL_HEVC = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-STREAM-INF:BANDWIDTH=5589060,CODECS="hvc1.1.6.L123.B0",RESOLUTION=1920x1080
v1080/video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=11863572,CODECS="hvc1.1.6.L153.B0",RESOLUTION=3840x2160
v2160/video.m3u8
`

  it("refuses, and says how many were offered and how many survived", () => {
    const filtered = ladderOf(ALL_HEVC, { videoCodecs: ["h264"] }, null)
    assert.isTrue(!filtered.ok)
    if (!filtered.ok) {
      assert.include(filtered.error.error, "left no rendition")
      assert.strictEqual(filtered.error.offered, 2, "a caller cannot fall back without knowing what was on offer")
      assert.strictEqual(filtered.error.kept, 0)
    }
  })

  it("lets a caller fall back to the unfiltered ladder, which is what readjusting means", () => {
    const narrow = ladderOf(ALL_HEVC, { videoCodecs: ["h264"] }, null)
    const ladder = !narrow.ok ? ladderOf(ALL_HEVC, {}, null) : narrow
    assert.isTrue(ladder.ok)
    if (ladder.ok) assert.strictEqual([...ladder.value.matchAll(/#EXT-X-STREAM-INF/g)].length, 2)
  })
})

describe("filtering trick play", () => {
  const MASTER = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-STREAM-INF:BANDWIDTH=3000000,CODECS="avc1.64001f",RESOLUTION=1280x720
v0/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="avc1.64001e",RESOLUTION=640x360
v1/index.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=300000,CODECS="avc1.64001f",RESOLUTION=1280x720,URI="v0/iframes.m3u8"
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,CODECS="avc1.64001e",RESOLUTION=640x360,URI="v1/iframes.m3u8"
#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=50000,CODECS="jpeg",RESOLUTION=320x180,URI="t0/index.m3u8"
#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=20000,CODECS="jpeg",RESOLUTION=160x90,URI="t1/index.m3u8"
`
  const MPD = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period id="0" start="PT0S">
    <AdaptationSet id="1" contentType="video" mimeType="video/mp4">
      <Representation id="v0" bandwidth="3000000" width="1280" height="720" codecs="avc1.64001f"><SegmentTemplate media="v0/$Number$.m4s" initialization="v0/init.mp4" duration="2"/></Representation>
    </AdaptationSet>
    <AdaptationSet id="2" contentType="video" mimeType="video/mp4">
      <EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>
      <Representation id="v0-trick" bandwidth="300000" width="1280" height="720" codecs="avc1.64001f"><SegmentTemplate media="v0t/$Number$.m4s" initialization="v0t/init.mp4" duration="2"/></Representation>
    </AdaptationSet>
    <AdaptationSet id="3" contentType="image" mimeType="image/jpeg">
      <Representation id="t0" bandwidth="50000" width="1600" height="360"><EssentialProperty schemeIdUri="http://dashif.org/thumbnail_tile" value="5x2"/><SegmentTemplate media="t0/$Number$.jpg" duration="10"/></Representation>
      <Representation id="t1" bandwidth="20000" width="800" height="180"><EssentialProperty schemeIdUri="http://dashif.org/thumbnail_tile" value="5x2"/><SegmentTemplate media="t1/$Number$.jpg" duration="10"/></Representation>
    </AdaptationSet>
  </Period>
</MPD>`
  const uris = (master: string) => [...master.matchAll(/URI="([^"]+)"/g)].map(([, uri]) => uri!)
  const mpd = () => parseManifest(MPD, { domParser: DOMParser })

  it("keeps the HLS trick-play tracks of the types trickplay_type names, every variant with them", () => {
    expect(uris(served(parseManifest(MASTER), "trickplay_type:iframe"))).toEqual(["v0/iframes.m3u8", "v1/iframes.m3u8"])
    expect(uris(served(parseManifest(MASTER), "trickplay_type:image"))).toEqual(["t0/index.m3u8", "t1/index.m3u8"])
    const none = served(parseManifest(MASTER), "trickplay_type:none")
    expect(uris(none)).toEqual([])
    expect(none.match(/#EXT-X-STREAM-INF/g)).toHaveLength(2)
  })

  it("keeps the HLS I-frame and image streams whose RESOLUTION height trickplay_height takes", () => {
    expect(uris(served(parseManifest(MASTER), "trickplay_height:90-360")).sort()).toEqual(["t0/index.m3u8", "t1/index.m3u8", "v1/iframes.m3u8"])
    expect(uris(served(parseManifest(MASTER), "trickplay_height:100-720;trickplay_type:image"))).toEqual(["t0/index.m3u8"])
  })

  it("keeps the MPD's trickmode and image AdaptationSets by type, and its thumbnails by one tile's height", () => {
    expect(representations(served(mpd(), "trickplay_type:iframe"))).toEqual(["v0", "v0-trick"])
    expect(representations(served(mpd(), "trickplay_type:image"))).toEqual(["v0", "t0", "t1"])
    expect(representations(served(mpd(), "trickplay_type:none"))).toEqual(["v0"])
    expect(representations(served(mpd(), "trickplay_height:0-100"))).toEqual(["v0", "t1"])
  })

  it("refuses a filter that leaves only thumbnails on both formats, since an image stream is not a rendition", () => {
    expect(filterErrorOf(parseManifest(MASTER), "video_height:0-100;trickplay_type:image")).toMatchObject({ offered: 4, kept: 0 })
    expect(filterErrorOf(mpd(), "video_height:0-100;trickplay_type:image")).toMatchObject({ offered: 2, kept: 0 })
  })

  it("holds one trick-play filter to another", () => {
    const spec = (query: string) => valueOf(specOf(query))
    expect(queryOf(intersectionOf(spec("trickplay_type:iframe,image;trickplay_height:0-720"), spec("trickplay_type:image;trickplay_height:180-2160"))!))
      .toBe("trickplay_type:image;trickplay_height:180-720")
    expect(intersectionOf(spec("trickplay_type:iframe"), spec("trickplay_type:image"))).toBeUndefined()
  })
})
