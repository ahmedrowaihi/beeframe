# beeframe/packager/drm

Content protection for a just-in-time origin: one `Protection` value that says how bytes are encrypted (`cbcs` or `cenc`), which key each track gets, which IV, and which DRM systems the manifests signal. It builds the PSSH boxes with the mediabunny fork's builders, encrypts an init and a segment under that `Protection` (deriving `cenc`'s per-segment IV itself), talks CPIX/SPEKE to a key server through [cpixts](https://github.com/ahmedrowaihi/cpixts), and puts a wrap/unwrap seam in front of any key a provider stores.

```sh
npm install beeframe
```

```ts
import { bytesOfHex } from "beeframe/base/Bytes"
import { clearKeysOf, staticProtection } from "beeframe/packager/drm/Domain"
import { ivStateFor } from "beeframe/packager/drm/Iv"
import { staticKeys } from "beeframe/packager/drm/Keys"

const protection = staticProtection({
  scheme: "cbcs",
  kid: bytesOfHex("101112131415161718191a1b1c1d1e1f")!,
  key: bytesOfHex("202122232425262728292a2b2c2d2e2f")!,
  systems: ["clearkey", "widevine", "fairplay"]
})

clearKeysOf(protection) // { "1011…1e1f": "2021…2e2f" }, as shaka's drm.clearKeys takes it
ivStateFor(protection, [1], 7, 0) // cbcs: ok with an empty map, the IV is constant

await staticKeys(protection)("stream-1", [1], null) // the protection, keyed for track 1
```

## Protection

`Protection` is `{ scheme, keys, iv, systems, fairplayKeyUri?, sampleAes?, licence? }`; `sampleAes` tells an origin serving HLS MPEG-TS for SAMPLE-AES under a key the player fetches, rather than AES-128, where FairPlay is SAMPLE-AES regardless. `keys` is one `{ trackId, kid, key }` per track of the media being protected; `systems` is the mediabunny fork's `DrmSystem`, each with the PSSH a manifest signals it with; `licence` is where a player should request a licence, for an app or harness that configures a CDM — the origin never calls it. `staticProtection` builds all of it from one key: it sizes the IV per scheme (16 bytes for `cbcs`, 8 for `cenc`), and builds the ClearKey, Widevine and PlayReady PSSH boxes; FairPlay and Irdeto (`IRDETO_SYSTEM_ID`) are signalled with none, since an Irdeto PSSH is its key server's own, which `cpixKeys` reads from the CPIX response. Under FairPlay, HLS names a key `skd://<kid>`, or the default kid by `fairplayKeyUri` when a key server states one (`fairplayKeyUriOf`). PlayReady under `cenc` needs the content key, because its v4.0 header carries a checksum derived from it. A CMAF HLS playlist states `cenc` as `METHOD=SAMPLE-AES-CTR` with no `IV` and `cbcs` as `SAMPLE-AES`; the origin refuses a `cbc1` or `cens` protection, which HLS names no method for, and FairPlay under `cenc`, with `KeyError`. Each system's PSSH is also written into the encrypted init's `moov`, and nothing is written when `systems` is empty. The DASH flow never needed it — shaka takes its init data from the MPD's `<cenc:pssh>` — so this is for a player that reads its init data from the media instead.

## Keys

**A `KeyRule` is a function of yours**: `(contentId, tracks, period)` to a `Protection`, or a promise of one, rejecting when
it has none. A key provider is whatever implements it — a vault, a row in your own catalogue, a licence service — and
a stream states it as `protection: (tracks, period) => rule(contentId, tracks, period)`, which the origin serves a rejection of as a
`KeyError` (`502`). `period` is `null` unless the stream rotates its key (`keyRotationSeconds`); then it is the
`CryptoPeriod` asked for, `{ index, start, duration }` in seconds of the presentation (`cryptoPeriodOf`), and the rule
answers each with that period's key, the same one every time it is asked. The helpers below build a rule for the cases that need no code:

```ts
import { forTracks, type KeyRule } from "beeframe/packager/drm/Keys"

const vault: KeyRule = async (contentId, tracks, period) => forTracks(staticProtection({ ...(await myVault.keyFor(contentId, period?.index)) }), tracks)
```

Providers that need machinery are modules you import on purpose, so their dependencies are taken only
when you take them. A rule rejects with `KeyError` for a track it has no key for, and swapping one for another
changes no caller.

**`staticKeys(protection)`** — one protection for every stream and every crypto period. For development, and for a key an operator already holds.

**`cpixKeys(options)`**, from [`beeframe/packager/cpix`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/packager/cpix#readme) — a CPIX/SPEKE key server. Its own package, so a deployment that holds keys elsewhere never installs a CPIX client. The kid is derived from the content id (and a crypto period's index), so protection is keyed by stream with no catalogue to hold kids, and the key server is asked once per stream, and per period of a rotating one as SPEKE v2 live rotation asks (a `ContentKeyPeriod` by index, the kid's usage rule a `KeyPeriodFilter` on it): what it answered is held for `keysKept` streams (`KEYS_KEPT`), and a failed exchange is asked again on the next request; SPEKE 1.0 and 2.0 are the same rule, and the CPIX version, auth, headers and an optional document key are options. The response's own PSSH is signalled where it carries one, and a system it says nothing about is signalled from the key here instead. An `explicitIV` in the response is used as the stream's IV under **both** schemes, because a licence server may bind the IV it hands a player: `cbcs` encrypts under it, and `cenc` counts up from it. One whose length is not the size the scheme declares (16 bytes for `cbcs`, 8 for `cenc`) is refused with a `KeyError` rather than quietly reshaping the per-segment counter.

```ts
import { nodeHashing } from "beeframe/packager/drm/NodeHashing"
import { KEYS_KEPT } from "beeframe/packager/drm/Keys"
import { basicAuth } from "cpixts/client"

const cpix = cpixKeys({
  endpoint: "https://keys.example/cpix",
  scheme: "cbcs",
  systems: ["widevine", "playready"],
  speke: "2.0",
  version: "2.3",
  auth: basicAuth("user", "secret"),
  keysKept: KEYS_KEPT,
  fetch,
  hashing: nodeHashing
})
```

Keys returned wrapped under a document key (CPIX §9) are unwrapped with the document key you give it; a response that carries a plain key while a document key is configured is refused rather than trusted, and a document key that does not unwrap the key fails with `KeyError`.

**`mintedKeys(options)`**, from `beeframe/packager/drm/Minted` — the origin mints its own keys: a key and kid once per stream, and once per crypto period of a rotating one (`keys/<contentId>@<index>`, created and never replaced), kept in the [`Store`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/store) its `store` names through its `wrapper`, read once and held for `keysKept` streams (`KEYS_KEPT`), and the same protection rebuilt from it on every later request; a failed read is not held. Give it the licence URLs so PlayReady's header names one.

Give it a `secret` too if more than one instance may mint. Minting is a write, and two instances minting the same stream at the same moment would otherwise mint two random keys, leaving one of them serving segments no manifest announces. With a shared secret the key and kid are derived from it and the stream, so both mint the same key and the race cannot be observed.

The derivation hashes through the `hashing` it is given: `nodeHashing` from `beeframe/packager/drm/NodeHashing` (`node:crypto`), or on a runtime without `node:crypto`, `webHashing` from `beeframe/packager/drm/Hash` (`crypto.subtle`, loading no `node:crypto`), as `serve`'s own `hashing` is. Both derive the same keys.

```ts
import { nodeHashing } from "beeframe/packager/drm/NodeHashing"
import { plainWrapper } from "beeframe/packager/drm/KeyWrap"
import { KEYS_KEPT } from "beeframe/packager/drm/Keys"
import { mintedKeys } from "beeframe/packager/drm/Minted"
import { memoryStore } from "beeframe/store/Store"

const producer = mintedKeys({
  scheme: "cenc",
  systems: ["widevine", "playready"],
  laUrl: "https://licence.example/playready",
  secret: new TextEncoder().encode(process.env.PRODUCER_SECRET ?? ""),
  keysKept: KEYS_KEPT,
  store: memoryStore(),
  wrapper: plainWrapper,
  hashing: nodeHashing
})
```

**`licenceKeys(options)`** — a key a licence server already knows: the key, its kid, the systems to signal, the licence URL and any header a licence request needs. This is what a public test licence server takes.

```ts
import { bytesOfHex } from "beeframe/base/Bytes"
import { licenceKeys } from "beeframe/packager/drm/Keys"

const licence = licenceKeys({
  scheme: "cenc",
  kid: bytesOfHex("101112131415161718191a1b1c1d1e1f")!,
  key: bytesOfHex("202122232425262728292a2b2c2d2e2f")!,
  systems: ["widevine", "playready"],
  licence: { url: "https://licence.example/drm", headers: { "X-Licence-Token": "…" } }
})
```


## The per-segment IV

`cbcs` encrypts every sample under one constant IV, so `ivStateFor` returns an empty map and two requests for the same segment produce the same bytes. `cenc` counts its IV up once per sample, so every segment must start somewhere no other segment reaches: `ivStateFor(protection, trackIds, n)` starts segment `n` one counter span above segment `n - 1`, measured from the stream's **own** IV (`iv + n · 2³²` for an 8-byte IV, `iv + n · 2⁶⁴` for 16), which keeps segments disjoint unless one holds more than 2³² samples. Measuring from the stream's IV rather than from zero is what lets an explicit IV from a key exchange be honoured without giving two segments the same keystream. `encryptSegment(init, bytes, protection, n)` is where that reaches the fork's encryptor, so no caller threads an `ivState` itself. The IVs an origin actually serves are read back out of the `senc` boxes it served, and the segments decrypt under an independent tool.

## Key rotation

A `TrackKey` may carry `keyPeriods` (`KeyPeriods`, `{ by: "decode-time" | "segment", periods }`), and `encryptInit`/`encryptSegment` pass them to the fork as `keyPeriods`: the samples of each period are encrypted under its own key, and a fragment that leaves the first period carries a `seig` sample group naming the key it used. One IV sequence runs on across a boundary, so nothing is reused.

A `KeyPeriod`'s `start` and `duration` are seconds on the track's **decode** timeline — what a fragment's `tfdt` states. A segment's presentation start is not the same number (they differ by the composition offset), so a boundary taken from a manifest time can land inside a segment.

A `SegmentKeyPeriod` states `segment` instead: the period opens at that segment's first fragment and runs until the next one opens, and `keyPeriodAt` is the one rule for which is in force at a segment, refusing one before the first or out of order. The encryptor is handed one fragment run at a time and knows no segment numbers, so it refuses one with a `KeyError`; `placedFor` restates it at the `tfdt` of the segment being encrypted, which is how a period lands exactly on a segment. `encryptInit`, `encryptSegment`, `encryptedLayout`, `ivStateFor` and `laneOf` return a `Result`, a `KeyError` their failure.

A stream that states `keyRotationSeconds` (MediaPackage's `KeyRotationIntervalSeconds`; `KEY_ROTATION_SECONDS` is its
300 s default) asks its rule for each crypto period its segments open in, and each segment is encrypted under the
key of the period its first segment of the lead rendition opens in. The init's `tenc` and the MPD's
`cenc:default_KID` state the first period the stream or a live window lists, and every segment names its own kid in a
`seig` group, the first period's too, so an init a player fetched under an earlier window still decrypts it. An HLS
media playlist writes each period's `EXT-X-KEY`s, one per system with its `KEYFORMAT`, where the key changes, CMAF and
MPEG-TS alike; MSS, whose one ProtectionHeader states the whole presentation, refuses it. A stream that also states
`periodTriggers: ["drm-key-rotation"]` (MediaPackage's `DRM_KEY_ROTATION`) opens an MPD Period at each key change
instead, each signalling its own `default_KID` and `pssh`: a Period starts where its crypto period does, so a live
refresh never moves its `@id` or `@start`, which needs segments that open on the crypto period's grid. Each rotated segment is
given its period's `pssh` for its `moof` (DASH-IF IOP v5 Part 6's in-band rotation), which the fork's encryptor
does not yet write.

## Keys at rest

Any provider that persists a content key wraps it first through the `Wrapper` it is given (`beeframe/packager/drm/KeyWrap`): `wrap` on the way in, `unwrap` on the way out, each a promise. `plainWrapper` stores keys exactly as they are and is **for local development only** — anything that can read the store can decrypt the content. In production pass a wrapper over KMS, an HSM or your own.

## Widevine is player-proven; PlayReady and FairPlay are signalling-only

A real Widevine CDM decrypts what this folder protects, and `pnpm verify-drm` asserts it on every run: a fixture encrypted under Axinom's public test key, played in headless Chrome, with the licence `POST` returning 200, a `MediaKeySession` reaching `usable`, an `encrypted` event carrying `cenc`, and frames decoding — against a corrupted-token control that reaches no key and decodes nothing. It is opt-in and needs the public internet ([findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md#a-real-widevine-licence-decrypts-origin-encrypted-content)).

PlayReady signalling is exercised against real players but no CDM has decrypted it here: the same Axinom token drives it, and it needs Windows Edge. FairPlay signalling ships (`skd://<kid>` in the HLS keys, the FairPlay system in `Protection.systems`) with no playback proof at all, because a FairPlay CKC needs an Apple FPS deployment package. Treat both as untested until you run them with your own browser and credentials.

## ClearKey is not an HLS option

shaka's HLS parser recognises only the `identity`, FairPlay, Widevine and PlayReady key formats, so a playlist that signals nothing but ClearKey's W3C common system fails to parse ([findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md#shaka-player-5210-cannot-parse-a-clearkey-only-hls-playlist)). Signal the systems your players use; ClearKey belongs to DASH and to test harnesses, where a key can be handed to the player directly.

## Requires the mediabunny fork

`mediabunny` is an npm alias to `@ahmedrowaihi/mediabunny`. The PSSH builders and the CMAF encryption this folder is built around are fork-only, so overriding the alias with upstream mediabunny breaks it.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [the production origin](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md).

MIT.
