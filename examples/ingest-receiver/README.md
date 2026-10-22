# A live ingest receiver

Accept a [DASH-IF Live Media Ingest](https://dashif.org/Ingest/) **Interface-1** push — an init per track,
then its segments — and read the channel's sliding window back as a live channel a manifest could be
written from. It assembles
[`beeframe/ingest`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/ingest#readme)
over [`beeframe/store`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/store#readme)'s
memory implementation, and nothing else.

```sh
node examples/ingest-receiver/src/Main.ts
```

## What it assembles

The receiver opens no socket: it is the WHATWG fetch contract, so this example hands it `PUT` requests
the way Node, Bun, Deno or a Worker would.

```ts
import { WHOLE_WINDOW } from "beeframe/ingest/Live"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { receiverOf } from "beeframe/ingest/Receiver"
import { memoryStore } from "beeframe/store/Store"

/** What a publisher pushes, by path under the channel, and the bytes of each. */
declare const PUSHES: ReadonlyArray<string>
declare const bytesOf: (push: string) => Uint8Array

const receiver = receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })
for (const push of PUSHES) {
  const body = bytesOf(push)
  await receiver.fetch(new Request(`https://ingest.example/ch1/${push}`, { method: "PUT", body }))
}
const channel = (await receiver.liveSourceOf("ch1").window()).listed(WHOLE_WINDOW)
```

The receiver decides from the path's CMAF extension which track an object belongs to, reads the timescale out of
an init's `mdhd`, measures each segment from the next one's decode time, and evicts what has rolled past
`windowSeconds`. `listed` turns that window into the playable renditions with each
segment's number, start and duration, the live edge, and where each object's bytes are held — which is
what a manifest writer needs and the only read side a caller should use.

The pushed objects in [`pushed/`](https://github.com/ahmedrowaihi/beeframe/tree/main/examples/ingest-receiver/pushed)
are one recorded Interface-1 sequence: three video and three audio segments of two seconds, with their inits.

[`beeframe/store/BucketStore`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/store#over-a-bucket)'s `Store`
in place of the memory one is what makes several receivers act as one: the window is written against the
version it was read at, so a receiver that lost a race applies its push to what is there now instead of
dropping the other's segment.

## What it prints

```
channel ch1: 2 renditions, target 2.043s, 8 pushes
  v0 video avc1.64000b @12800: segments 0,1,2 covering 6.000s
  a0 audio mp4a.40.2 @22050: segments 0,1,2 covering 6.130s
  v0 init bytes at ch1/v0/init.cmfv%<id>
  a0 init bytes at ch1/a0/init.cmfa%<id>
```

Each init is kept under its push path plus an id of that holding, so a track whose init changes keeps the earlier one
for the segments it still decodes.

`src/Main.test.ts` runs this entry point and asserts the channel it read back over `fetch`: the two playable renditions,
the timescale from the init, the segment numbering, and the store key each object's bytes are under.

MIT.
