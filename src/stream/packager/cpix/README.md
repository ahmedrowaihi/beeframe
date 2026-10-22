# beeframe/packager/cpix

CPIX/SPEKE key exchange as a `KeyRule` for [`beeframe/packager/drm`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/packager/drm#readme).

```ts
import { nodeHashing } from "beeframe/packager/drm/NodeHashing"
import { KEYS_KEPT } from "beeframe/packager/drm/Keys"
import { cpixKeys, SPEKE_DEFAULT } from "beeframe/packager/cpix/Cpix"

const keys = cpixKeys({
  endpoint: "https://speke.example/v2/copyProtection",
  scheme: "cbcs",
  systems: ["widevine", "playready"],
  speke: SPEKE_DEFAULT,
  keysKept: KEYS_KEPT,
  fetch,
  hashing: nodeHashing
})

const protection = await keys("stream-1", [1, 2], null)
const rotated = await keys("live-1", [1, 2], { index: 7, start: 2100, duration: 300 })
```

```sh
npm install beeframe cpixts
```

One exchange per stream, and per crypto period of a stream that rotates: the kid is derived from the content id and
the period's index, so its key never changes, and what the key server answered is held for `keysKept` streams and
periods. A period is asked as SPEKE v2 live rotation asks: a `ContentKeyPeriodList` of that one `ContentKeyPeriod`,
by index, and the kid's `ContentKeyUsageRule` a `KeyPeriodFilter` on it. A failed exchange is not held; the next request asks again.

`systems` takes `clearkey`, `widevine`, `playready`, `fairplay` and `irdeto` (MediaPackage's `IRDETO`, system id
`80a6be7e-1448-4c37-9e70-d5aebe04c8d2`, `IRDETO_SYSTEM_ID`): each is asked for by its system id and signalled with
the PSSH the response carries for it, in the MPD and in each init. Irdeto's PSSH is its key server's own, so a
response that carries none signals Irdeto with no PSSH.

**Its own folder on purpose.** A CPIX client is a third-party library, and a deployment that holds its
keys anywhere else should not acquire one by importing the key interface. `cpixts` is an optional peer of
beeframe that only this folder imports: `beeframe/packager/drm` brings no CPIX client, and a host
that never imports `beeframe/packager/cpix` never installs one.

The same applies in the other direction: `cpixKeys` is a plain function returning a `KeyRule`, so it
composes with any other rule a stream's `protection` calls and is not a mode you select from a list.

MIT.
