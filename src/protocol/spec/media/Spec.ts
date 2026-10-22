import {
  type Infer,
  array,
  atLeast,
  between,
  boolean,
  check,
  describe,
  int,
  literal,
  maxLength,
  maxProperties,
  nonEmptyArray,
  normalize,
  nullOr,
  number,
  optional,
  record,
  refine,
  string,
  struct,
  union,
  unique,
  withDefault
} from "beeframe/schema/Schema"

export const Codec = literal("avc1", "hvc1", "av01")
export const Rendition = literal("144p", "360p", "720p", "1080p", "2160p")
const Renditions = check(nonEmptyArray(Rendition), unique(), maxLength(Rendition.literals.length))

export const FAULTS_MAX = 64
export const STITCHES_MAX = 64
export const NAME_MAX = 256
export const HEADERS_MAX = 32
export const HEADER_VALUE_MAX = 4096

export const Audio = literal("demuxed", "muxed", "video-only", "audio-only")
export const FrameRate = literal("24000:1001", "25", "30000:1001", "50", "60000:1001", "vfr")

/** The picture height in lines each rendition names. */
export const HEIGHTS = { "144p": 144, "360p": 360, "720p": 720, "1080p": 1080, "2160p": 2160 } as const satisfies Record<Infer<typeof Rendition>, number>

/** Frames per second each constant frame rate names. */
export const FRAMES_PER_SECOND = {
  "24000:1001": 24000 / 1001,
  "25": 25,
  "30000:1001": 30000 / 1001,
  "50": 50,
  "60000:1001": 60000 / 1001
} as const satisfies Record<Exclude<Infer<typeof FrameRate>, "vfr">, number>
export const DynamicRange = literal("sdr", "hdr10", "hlg")
/** Every track a fault counts segments of, in the order a request is matched against them. */
export const TRACKS = ["video", "audio"] as const

export const Track = literal(...TRACKS)
export const SegmentSeconds = literal(1, 2, 4, 6)

export const Reason = literal(
  "webvtt-needs-segmented",
  "ttml-cannot-be-indexed",
  "ts-cannot-be-indexed",
  "ts-cannot-be-encrypted",
  "ts-cannot-be-low-latency",
  "cea608-needs-video",
  "vfr-needs-avc1",
  "vfr-needs-360p-720p-1080p",
  "vfr-needs-sdr",
  "2160p-needs-sdr",
  "fairplay-needs-cbcs",
  "multiple-keys-need-clearkey",
  "per-track-keys-need-muxed",
  "live-needs-segmented",
  "low-latency-cannot-be-muxed",
  "part-must-be-shorter-than-segment",
  "live-duration-under-three-segments"
)
export type Reason = Infer<typeof Reason>

const Drm = struct({
  system: describe(literal("clearkey", "widevine", "playready", "fairplay"), "DRM system signalled in the manifests. Only clearkey keys are published for playback."),
  scheme: withDefault(describe(literal("cenc", "cbcs"), "cenc is AES-CTR; cbcs is AES-CBC pattern encryption, required by FairPlay."), "cenc"),
  keys: withDefault(
    describe(literal("single", "per-track", "rotating"), "single: one key for everything; per-track: a key per track; rotating: keys change over time."),
    "single"
  )
})
export type Drm = Infer<typeof Drm>

export const Live = struct({
  lowLatency: withDefault(describe(boolean, "LL-HLS parts with blocking playlist reload, and LL-DASH chunked delivery."), false),
  partSeconds: withDefault(
    describe(literal(0.5, 1), "LL-HLS part and LL-DASH chunk length in seconds, shorter than segmentSeconds. Used only with lowLatency."),
    0.5
  ),
  window: withDefault(
    describe(
      check(int, between(3, 30)),
      "Segments of segmentSeconds each live playlist lists back from the edge, as the origin lists a live source: that many video segments, every other track's that overlap them, and the MPD's timeShiftBufferDepth. Apple HLS Authoring 8.11 wants at least 6; RFC 8216bis 6.2.2 needs 3."
    ),
    6
  ),
  duration: withDefault(
    describe(
      nullOr(check(int, between(1, 86_400))),
      "Seconds the live event runs from the run's creation, at least three segments. Then it ends: media playlists gain EXT-X-ENDLIST, the MPD @mediaPresentationDuration without @minimumUpdatePeriod, and the final window stays available. null runs forever."
    ),
    null
  )
})
export type Live = Infer<typeof Live>

export const StreamSpec = struct({
  codec: withDefault(describe(Codec, "Video codec. hvc1 is the HEVC sample entry Apple players require."), "avc1"),
  renditions: withDefault(describe(Renditions, "The video ladder, each rendition encoded from the same source."), ["720p"]),
  audio: withDefault(describe(Audio, "demuxed: a separate audio rendition; muxed: audio inside each video segment; or one track only."), "demuxed"),
  frameRate: withDefault(describe(FrameRate, "Frames per second as a rational; vfr uses a variable-frame-rate source."), "25"),
  dynamicRange: withDefault(describe(DynamicRange, "sdr, or HDR as PQ (hdr10) or HLG."), "sdr"),
  container: withDefault(
    describe(
      literal("cmaf", "ts"),
      "cmaf: fragmented MP4 segments, in HLS and DASH. ts: MPEG-TS segments, which only HLS carries, so no MPD is written."
    ),
    "cmaf"
  ),
  addressing: withDefault(
    describe(
      literal("segmented", "byterange-indexed", "byterange-listed"),
      "segmented: one file per segment; byterange-indexed: one file located through its sidx; byterange-listed: one file with byte ranges in the manifest."
    ),
    "segmented"
  ),
  drm: withDefault(describe(nullOr(Drm), "null for a clear stream."), null),
  subtitles: withDefault(
    describe(nullOr(literal("webvtt", "ttml", "cea608")), "null for none. cea608 captions ride inside the video bitstream and are not in the manifests."),
    null
  ),
  segmentSeconds: withDefault(
    describe(SegmentSeconds, "Target segment duration and key-frame interval in seconds, for VOD and live. RFC 8216bis recommends 6."),
    2
  ),
  live: withDefault(describe(nullOr(Live), "null for VOD; an object serves a sliding live window over the source."), null)
})
export type StreamSpec = Infer<typeof StreamSpec>

const SegmentNumber = describe(check(int, atLeast(1)), "Media segment number within `track`, counting from 1.")
const track = withDefault(describe(Track, "Which track's segments `segment` counts."), "video")
const errorStatus = (description: string) => describe(check(int, between(400, 599)), description)

/** The longest a delay fault holds a response, so a server under the studio idles out only after it. */
export const DELAY_MS_MAX = 110_000

export const Fault = union([
  describe(
    struct({ kind: literal("status"), status: errorStatus("HTTP status served instead of the segment."), segment: SegmentNumber, track }),
    "Fails one segment with an HTTP error status."
  ),
  describe(struct({ kind: literal("truncate"), segment: SegmentNumber, track }), "Serves only the first half of one segment's bytes."),
  describe(
    struct({
      kind: literal("delay"),
      ms: describe(check(int, between(1, DELAY_MS_MAX)), "Milliseconds held before the response starts."),
      segment: optional(describe(SegmentNumber, "Omit to delay every media segment of `track`.")),
      track
    }),
    "Holds a response before sending it."
  ),
  describe(struct({ kind: literal("ignore-range") }), "Serves Range requests with 200 and the whole file."),
  describe(struct({ kind: literal("omit-length") }), "Sends no Content-Length."),
  describe(
    struct({ kind: literal("drop-segment"), segment: SegmentNumber, track }),
    "Proxy only: removes one segment from every served media playlist, leaving EXT-X-MEDIA-SEQUENCE as upstream sent it; in DASH, a hole in every $Time$ SegmentTimeline."
  ),
  describe(struct({ kind: literal("gap"), segment: SegmentNumber, track }), "Proxy only, HLS: tags the segment with EXT-X-GAP, and the segment responds 404."),
  describe(
    struct({ kind: literal("missing-segment"), segment: SegmentNumber, track }),
    "The segment stays listed without a tag and responds 404, as a lost origin object does."
  ),
  describe(
    struct({
      kind: literal("stale-playlist"),
      segment: SegmentNumber,
      seconds: describe(check(int, between(1, 600)), "How long the same playlist is served."),
      track
    }),
    "Proxy only: once `segment` is listed, every media playlist or the MPD stops changing for `seconds`."
  ),
  describe(
    struct({
      kind: literal("sequence-shift"),
      segment: SegmentNumber,
      by: describe(
        check(int, refine((by: number) => by !== 0 || "not zero")),
        "Added to EXT-X-MEDIA-SEQUENCE, or to @startNumber of DASH $Number$ templates; negative rewinds."
      ),
      track
    }),
    "Proxy only: once `segment` is listed, the sequence number jumps by `by` with the same URIs (HLS) or timeline (DASH)."
  ),
  describe(struct({ kind: literal("hide-discontinuity"), track }), "Proxy only, HLS: removes every EXT-X-DISCONTINUITY tag."),
  describe(
    struct({
      kind: literal("extinf"),
      factor: describe(
        check(number, between(0.1, 10)),
        "Multiplies the EXTINF duration, or a DASH SegmentTimeline@d; EXT-X-TARGETDURATION is unchanged."
      ),
      segment: optional(describe(SegmentNumber, "Omit to scale every segment of `track`.")),
      track
    }),
    "Proxy only: misstates segment durations."
  ),
  describe(
    struct({
      kind: literal("endlist-early"),
      segment: optional(describe(SegmentNumber, "The last segment listed; omit to end at the run's first load.")),
      track
    }),
    "Proxy only: ends a live playlist after `segment` (DASH: @mediaPresentationDuration set, @minimumUpdatePeriod removed) and serves it unchanged from then on."
  ),
  describe(struct({ kind: literal("endlist-remove"), track }), "Proxy only, HLS: strips EXT-X-ENDLIST, so an ended playlist never says so."),
  describe(
    struct({ kind: literal("interstitial-asset"), status: errorStatus("HTTP status every file of the ad asset responds with instead of its bytes.") }),
    "Needs a stitch with delivery interstitial: its ad asset is unavailable, as an ad server that is down is. The primary stream is untouched, so what this tests in a player is whether it keeps playing it."
  ),
  describe(
    struct({ kind: literal("interstitial-list-malformed") }),
    "Needs a stitch with delivery interstitial-list: the asset list responds 200 with bytes that are not JSON, as a broken ad server does. What it tests in a player is whether it gives up the break and keeps playing."
  ),
  describe(
    struct({ kind: literal("interstitial-list-empty") }),
    "Needs a stitch with delivery interstitial-list: the asset list returns an empty ASSETS array, as an ad server with nothing to fill does. The break is announced and then has no ad, so the player should play straight through it."
  ),
  describe(
    struct({
      kind: literal("init-mismatch"),
      segment: describe(check(int, atLeast(2)), "The first video segment after the discontinuity."),
      track: withDefault(literal("video"), "video")
    }),
    "Generated VOD HLS with two or more video renditions and no stitches: from `segment` on, each video playlist adds EXT-X-DISCONTINUITY and an EXT-X-MAP naming the next rendition's init, so the player is given an init whose SPS does not match its segments. A decode failure, not a freeze: what it tests in a player is whether it tells the application."
  ),
  describe(
    struct({ kind: literal("decode-order"), segment: SegmentNumber, track }),
    "Zeroes a segment's sample composition offsets, so its frames present in decode order: each group of pictures plays with its B and P frames swapped, which reads as motion going briefly backwards. What a packager serves when it decides a stream's reorder depth once and a later segment disagrees."
  ),
  describe(
    struct({ kind: literal("scte35-bad-crc") }),
    "Needs a stitch with signal scte35: every splice_info_section served carries a wrong CRC_32, as a public USP origin does."
  ),
  describe(
    struct({ kind: literal("scte35-pts-wrap") }),
    "Needs a stitch with signal scte35: each section's pts_adjustment is 2^33 - pts_time, so pts_time + pts_adjustment wraps to 0, as livesim2 did."
  )
])
export type Fault = Infer<typeof Fault>

const UpstreamUrl = normalize(
  check(string, refine((url: string) => /^https?:$/.test(URL.parse(url)?.protocol ?? "") || "an absolute http or https URL")),
  (url) => new URL(url).href
)

export const GeneratedSource = struct({
  kind: describe(literal("generated"), "A stream beeframe encodes and packages."),
  ...StreamSpec.fields
})
export type GeneratedSource = Infer<typeof GeneratedSource>

export const ProxySource = struct({
  kind: describe(literal("proxy"), "A real HLS or DASH stream, passed through with the faults applied."),
  url: describe(UpstreamUrl, "The upstream HLS playlist (master or media) or DASH MPD."),
  headers: withDefault(
    describe(
      check(record(string, check(string, maxLength(HEADER_VALUE_MAX))), maxProperties(HEADERS_MAX)),
      "Sent only to the url's origin, e.g. authorization. Values are redacted in every response."
    ),
    {}
  )
})
export type ProxySource = Infer<typeof ProxySource>

export const Source = union([ProxySource, GeneratedSource])
export type Source = Infer<typeof Source>

export const MismatchField = literal("profile", "level", "resolution", "frameRate", "channels", "audioCodec", "timescale")

export const Clip = struct({
  codec: Codec,
  renditions: Renditions,
  frameRate: FrameRate
})
export type Clip = Infer<typeof Clip>

export const Stitch = check(
  struct({
    at: describe(
      check(int, atLeast(0)),
      "Seconds after the live edge of the run's first playlist load (VOD: after its start) where the first break begins."
    ),
    every: withDefault(describe(nullOr(check(int, atLeast(3))), "Seconds between break starts; more than `duration`. null for one break. Live only."), null),
    duration: describe(check(int, between(2, 60)), "Seconds of the stream the break replaces, rounded up to whole segments."),
    clip: withDefault(
      describe(
        nullOr(Clip),
        "The generated ad; null picks the nearest match to a proxied upstream, or a generated stream's own codec, renditions, frame rate, audio and dynamic range."
      ),
      null
    ),
    delivery: withDefault(
      describe(
        literal("spliced", "interstitial", "interstitial-list"),
        "spliced: the break's segments are replaced by the ad, so the player sees one timeline. interstitial: the playlist carries an EXT-X-DATERANGE with CLASS=\"com.apple.hls.interstitial\" and X-ASSET-URI naming the ad, the primary timeline is left alone, and the player fetches and schedules it itself. interstitial-list: the same, with X-ASSET-LIST naming a JSON document that lists the ad, as an ad server returns one. Both are HLS only, and need EXT-X-PROGRAM-DATE-TIME, which START-DATE is read from."
      ),
      "spliced"
    ),
    assetList: withDefault(
      describe(
        struct({
          duration: withDefault(
            describe(
              literal("number", "string"),
              "How each asset's DURATION is written in the list. number: shaka reads it as one. string: hls.js's own types say a string, and it parses with parseFloat. Neither is wrong by the format, so which a player tolerates is what a run measures."
            ),
            "number"
          )
        }),
        "With delivery interstitial-list, how the asset list is written."
      ),
      { duration: "number" }
    ),
    timestamps: withDefault(
      describe(
        literal("reset", "continuous"),
        "reset: the ad's timestamps start at 0; continuous: they continue from the upstream segment the ad replaces. HLS only: a DASH Period maps its own timestamps."
      ),
      "reset"
    ),
    signal: withDefault(
      describe(
        literal("none", "daterange", "scte35"),
        "daterange: HLS gets an EXT-X-DATERANGE at the break and a second with the same ID and DURATION at the return (needs EXT-X-PROGRAM-DATE-TIME); DASH gets an EventStream urn:com:beeframe:ad Event spanning the ad Period. scte35: the same DATERANGE pair with SCTE35-OUT and SCTE35-IN plus EXT-X-CUE-OUT and EXT-X-CUE-IN; DASH gets an urn:scte:scte35:2014:xml+bin Event, and generated DASH also emsg boxes."
      ),
      "none"
    ),
    scte35: withDefault(
      describe(
        struct({
          command: withDefault(
            describe(
              literal("splice_insert", "time_signal"),
              "splice_insert: an out/in pair with the break duration; time_signal: Provider Placement Opportunity start (0x34) and end (0x35) segmentation descriptors."
            ),
            "splice_insert"
          ),
          hls: withDefault(
            describe(
              nonEmptyArray(literal("daterange", "cue", "oatcls")),
              "HLS carriage. daterange: EXT-X-DATERANGE with SCTE35-OUT and SCTE35-IN; cue: EXT-X-CUE-OUT and EXT-X-CUE-IN, as USP sends; oatcls: AWS Elemental's EXT-OATCLS-SCTE35 on the first slot and EXT-X-CUE-OUT-CONT:ElapsedTime,Duration,SCTE35 on each later one."
            ),
            ["daterange", "cue"]
          )
        }),
        "With signal scte35, the splice command sent and how HLS carries it."
      ),
      { command: "splice_insert", hls: ["daterange", "cue"] }
    )
  }),
  refine((stitch: { readonly every: number | null; readonly duration: number }) =>
    stitch.every === null || stitch.every > stitch.duration || { path: ["every"], message: "every must be more than duration" })
)
export type Stitch = Infer<typeof Stitch>

type Kind = Fault["kind"]

interface FaultFacts {
  /** Served by rewriting the playlists or MPD a proxy relays, which only a proxied stream has. */
  readonly playlist: boolean
  /** A request it hits is refused with an error status: the fault's own `status`, else 404. */
  readonly refuses: boolean
  /** A response it hits is served with its bytes changed, under an ETag of its own and with no upstream validator. */
  readonly rewritesBytes: boolean
  /** It changes the SCTE-35 sections a stitch writes, so a playlist carrying them names it among its faults. */
  readonly scte35: boolean
  /** Checking it needs a proxied HLS stream's media playlist of its `track`, fetched when the scenario is created. */
  readonly needsMediaPlaylists: boolean
  /** Why a scenario cannot carry it; `null` when it can. */
  readonly refusal: (scenario: { readonly stream: Source; readonly stitches: ReadonlyArray<Stitch> }) => string | null
}

const ANYWHERE = () => null

const needsAssetList = (kind: Kind): FaultFacts["refusal"] => ({ stitches }) =>
  stitches.some(({ delivery }) => delivery === "interstitial-list") ? null : `${kind} changes an asset list, and no stitch has delivery interstitial-list`

const response = { playlist: false, refuses: false, rewritesBytes: false, scte35: false, needsMediaPlaylists: false, refusal: ANYWHERE } as const
const playlist = {
  ...response,
  playlist: true,
  refusal: ({ stream }) => (stream.kind === "generated" ? "playlist faults rewrite a relayed playlist, and a generated stream needs stream kind proxy" : null)
} as const satisfies FaultFacts

const scte35 = (kind: Kind) => ({
  ...response,
  scte35: true,
  refusal: ({ stitches }) =>
    stitches.some(({ signal }) => signal === "scte35") ? null : `${kind} changes SCTE-35 sections, and no stitch has signal scte35`
} as const satisfies FaultFacts)

/** What each fault kind is, whatever stream it is served on: one entry per kind, which the compiler demands. */
export const FAULTS = {
  status: { ...response, refuses: true },
  truncate: { ...response, rewritesBytes: true },
  delay: response,
  "ignore-range": response,
  "omit-length": response,
  "decode-order": {
    ...response,
    rewritesBytes: true,
    refusal: ({ stream }) =>
      stream.kind === "generated" && stream.container === "ts" ? "decode-order zeroes fragmented MP4 composition offsets, and container ts has none" : null
  },
  "missing-segment": { ...response, refuses: true },
  "drop-segment": playlist,
  gap: { ...playlist, refuses: true },
  "stale-playlist": { ...playlist, needsMediaPlaylists: true },
  "sequence-shift": playlist,
  "hide-discontinuity": playlist,
  extinf: playlist,
  "endlist-early": playlist,
  "endlist-remove": playlist,
  "interstitial-asset": {
    ...response,
    refuses: true,
    refusal: ({ stitches }) =>
      stitches.some(({ delivery }) => delivery !== "spliced") ? null : "interstitial-asset refuses an ad asset, and no stitch has delivery interstitial"
  },
  "interstitial-list-malformed": { ...response, refusal: needsAssetList("interstitial-list-malformed") },
  "interstitial-list-empty": { ...response, refusal: needsAssetList("interstitial-list-empty") },
  "init-mismatch": {
    ...response,
    rewritesBytes: true,
    refusal: ({ stitches, stream }) =>
      stream.kind === "generated" && stream.renditions.length >= 2 && stream.live === null && stream.addressing === "segmented" && stitches.length === 0
        ? null
        : "init-mismatch needs a generated VOD stream with segmented addressing, two or more renditions and no stitches"
  },
  "scte35-bad-crc": scte35("scte35-bad-crc"),
  "scte35-pts-wrap": scte35("scte35-pts-wrap")
} as const satisfies { readonly [K in Kind]: FaultFacts }

type PlaylistKind = { [K in Kind]: (typeof FAULTS)[K]["playlist"] extends true ? K : never }[Kind]

/** A fault served by changing a playlist rather than the bytes a segment is served with. */
export type PlaylistFault = Extract<Fault, { readonly kind: PlaylistKind }>

export const isPlaylistFault = (fault: Fault): fault is PlaylistFault => FAULTS[fault.kind].playlist

type Scte35Kind = { [K in Kind]: (typeof FAULTS)[K]["scte35"] extends true ? K : never }[Kind]

/** A fault that changes the SCTE-35 sections a stitch writes. */
export type Scte35Fault = Extract<Fault, { readonly kind: Scte35Kind }>

export const isScte35Fault = (fault: Fault): fault is Scte35Fault => FAULTS[fault.kind].scte35

/** The tracks whose media playlists checking `faults` needs fetched. */
export const mediaPlaylistTracksOf = (faults: ReadonlyArray<Fault>): ReadonlySet<Infer<typeof Track>> =>
  new Set(faults.flatMap((fault) => (FAULTS[fault.kind].needsMediaPlaylists && "track" in fault ? [fault.track] : [])))

/** The status a request the fault hits is refused with; `null` when it is answered with bytes. */
export const refusedWith = (fault: Fault): number | null => {
  if (!FAULTS[fault.kind].refuses) return null
  return "status" in fault ? fault.status : 404
}

/** The body of `POST /v1/scenarios`: what to serve and how the origin misbehaves while serving it. */
export const ScenarioSpec = check(
  struct({
    name: withDefault(describe(check(string, maxLength(NAME_MAX)), "A label for the scenario."), ""),
    stream: Source,
    faults: withDefault(describe(check(array(Fault), maxLength(FAULTS_MAX)), "Applied to every run of the scenario, in order."), []),
    stitches: withDefault(
      describe(
        check(array(Stitch), maxLength(STITCHES_MAX)),
        "Ad breaks that replace segments of the stream with a generated clip, behind DISCONTINUITY in HLS and as an ad Period in DASH."
      ),
      []
    )
  }),
  refine((spec: { readonly stream: Source; readonly faults: ReadonlyArray<Fault>; readonly stitches: ReadonlyArray<Stitch> }) => {
    for (const { kind } of spec.faults) {
      const issue = FAULTS[kind].refusal(spec)
      if (issue !== null) return { path: ["faults"], message: issue }
    }
    return true
  })
)
export type ScenarioSpec = Infer<typeof ScenarioSpec>
