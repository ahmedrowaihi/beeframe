# beeframe/cmcd

Parse CMCD v2 ([CTA-5004-B](https://cdn.cta.tech/cta/media/media/resources/standards/cta-5004-b-final.pdf)): request mode from a URL's `CMCD` query parameter and the `CMCD-Object`, `-Request`, `-Session` and `-Status` headers, and Event Mode bodies of LF-separated records. Values are RFC 8941 structured fields decoded to JSON. It also writes the response half, CMSD ([CTA-5006](https://cdn.cta.tech/cta/media/media/resources/standards/cta-5006-final.pdf)). No dependencies. Extracted from [beeframe](https://github.com/ahmedrowaihi/beeframe).

```sh
npm install beeframe
```

```ts
import { cmcdFromRequest, isEventContentType, parseCmcd, recordsOf } from "beeframe/cmcd"

cmcdFromRequest("/seg-1.m4s?CMCD=bl%3D(2000)%2Csid%3D%22s1%22", { "CMCD-Status": "rtp=12000" })
// { bl: [2000], sid: "s1", rtp: 12000 }

parseCmcd('br=(3000;v),ot=v') // { br: [{ value: 3000, params: { v: true } }], ot: "v" }

if (isEventContentType("application/cmcd")) recordsOf("e=ps,sta=p,ts=1\ne=ps,sta=") // [{ e: "ps", sta: "p", ts: 1 }]
```

```ts
import { serializeCmsdStatic } from "beeframe/cmcd/Cmsd"

serializeCmsdStatic({ objectType: "m", streamType: "v", mqcs: undefined }) // ot=m,st=v
```

A field or record that fails to parse is ignored alone, never thrown: `parseCmcd` returns `null`, `cmcdFromRequest` skips that field (a later field's key wins), `recordsOf` drops that record. Byte sequences decode with Node's `Buffer`.

What the origin states, and no more. `CMSD-Static` is `st` (`v` for VOD, `l` for a channel) on every response it builds, plus `ot` for a manifest (`m`) and an init segment (`i`). A media segment has no `ot`, because the origin does not know at that point whether it is audio or video, and no `d` or `br` is sent. A live segment whose publisher stated a media quality confidence score carries it on as MediaPackage's PublishMQCS does: `com.amazonaws-mqcs="90"` (`MQCS_KEY`), the key the receiver reads it from on the push. No `etp`, `rd`, `rtt` or `mb` is sent, because the origin measures none of them.

It writes **no** `CMSD-Dynamic`. A cache stores a response's headers with its body, so a header about one request is replayed to every later viewer of that object — `pnpm verify-cdn` shows Varnish and nginx replaying the stored ones on every hit — and `CMSD-Dynamic` is per-hop by definition. What the origin's own cache did is in its metrics (`origin_segment_memo_hits`, `origin_segment_memo_misses`), which a host exports however it likes.

There is deliberately no findings rule for CMSD. For one to be writable, a real player must be seen changing what it does after a response carrying one of these fields (a different rendition or request interval, with the CMSD value on that response in the run's recorded requests) and echoing it back as `cmsdd` or `cmsds` in Event Mode. Until that is observed from this origin, a rule would encode a guess about player behaviour.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

MIT.
