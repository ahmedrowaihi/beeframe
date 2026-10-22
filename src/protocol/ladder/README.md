# beeframe/ladder

Which renditions a manifest offers.

A rendition filter (`FilterSpec`: height, bitrate, frame rate, codecs, dynamic range, audio and subtitle
languages, trick-play type and height, …, each numeric axis a list of ranges and single values) and the HLS and DASH transforms it means, with MediaPackage's
[`aws.manifestfilter`](https://docs.aws.amazon.com/mediapackage/latest/ug/manifest-filtering.html) query
grammar beside it in `beeframe/ladder/Aws`. Pure: no I/O, no network, no origin. One call
takes a manifest's text, a filter and the base its links should point at, and gives back the filtered
text — so a service that already resolves and serves media can offer device-targeted ladders without a
second encode, a second manifest to maintain, or an origin in front of its CDN.

```ts
import { ladderOf } from "beeframe/ladder"
import { specOf } from "beeframe/ladder/Aws"

/** A master playlist or an MPD, as text. */
declare const master: string

const spec = specOf("video_codec:h264;video_height:0-720")
const filtered = spec.ok ? ladderOf(master, spec.value, "https://cdn.example/v/t/cmaf/") : spec

if (!filtered.ok) {
  // a `FilterError`: the grammar refused it, or nothing survived (`offered`, `kept`); `error` says why, and belongs in a 400
} else {
  // `filtered.value` is a manifest listing only the renditions that survived
}
```

Which renditions a manifest offers is a master-level question, so filtering the master is usually all a
service needs: rung playlists and segments have nothing to filter and can stay on the CDN untouched.
Links are rebased so the filtered document points wherever you say — pass the CDN's own base and only
that one small document passes through your service.

`intersectionOf` holds one filter to another — a request's to what a viewer's token entitles them to — and
`Aws`'s `queryOf` writes the result back in one fixed order, so one class of viewer is one cache entry.
`AWS_FILTER_PARAM` is the query parameter it travels under, and `awsManifestFilter` reads it off a `Request`: the
origin's default `filterOf`, which a host replaces with its own rule over a header, a token or another grammar.

See [the origin's manifest filtering](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md)
for the filter grammar in full, and for using it inside an origin rather than beside one.

## Licence

MIT
