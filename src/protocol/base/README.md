# beeframe/base

What every other folder shares and none owns: a `Result`, JSON and its guards, one byte codec, the numbers media
times are compared and written with, and a bounded map. It imports nothing and uses no Node globals and nothing of the
DOM, so it runs anywhere the language does. Part of [beeframe](https://github.com/ahmedrowaihi/beeframe).

```ts
import { Bounded } from "beeframe/base/Bounded"
import { base64Of, bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { isRecord, isText, parseJson } from "beeframe/base/Json"
import { round3 } from "beeframe/base/Numbers"

export const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f") // undefined for text that is not hex

export const named = (text: string): string | undefined => {
  const parsed = parseJson(text)
  if (!parsed.ok || !isRecord(parsed.value)) return undefined
  const { name } = parsed.value
  return isText(name) ? name : undefined
}

export const seconds = round3(10 / 3) // 3.333

const kept = new Bounded<string, Uint8Array>({ capacity: 64, weight: { of: (bytes) => bytes.length, limit: 1 << 20 } })
kept.set("a", Uint8Array.of(1, 2))
export const signalled = kid === undefined ? "" : `${hexOf(kid)} ${base64Of(kept.get("a") ?? kid)}`
```

- `Result`: `Result<A, E>`, `{ ok: true, value }` or `{ ok: false, error }`, built by `ok` and `err` and mapped by
  `map`; `messageOf(cause)`, what a thrown value says.
- `Arrays`: `isNonEmpty`, the guard to a non-empty tuple.
- `Uri`: `decodedUri`, a percent-decoding, or `undefined` for text that is not UTF-8 percent-encoded; `queryTextOf`, a
  path's query up to its fragment.
- `Bits`: `bitReaderOf` (bits, exp-Golomb codes, zeros past the end with `exhausted` saying so) and `bitWriterOf`.
- `Json`: the `Json` type, `isText`, `isNumber` (finite), `isRecord` (an object, not an array), and `parseJson`, the
  parser's message as the failure.
- `Bytes`: `concat`, `sameBytes`, and one meaning per name: `hexOf`/`bytesOfHex` lowercase with no prefix (either case
  read), `base64Of`/`bytesOfBase64` RFC 4648 4 written padded and read with or without its padding, and
  `base64UrlOf`/`bytesOfBase64Url` RFC 4648 5 written unpadded. A decoder takes no whitespace and returns `undefined`
  for text that is not its encoding. `utf8Of` decodes UTF-8 as a `TextDecoder` does, and `descriptorsOf` walks an
  MPEG-2 descriptor loop.
- `Numbers`: `EPSILON` (seconds closer than this are one time), `round3` (seconds to the millisecond, as manifests write
  them), `sum`, and the MPEG-2 system clock: `TICKS_PER_SECOND` (90 kHz) and `PTS_WRAP` (2^33 ticks).
- `Bounded`: a `Map` keeping the `capacity` most recently used keys and, with a `weight`, only what stays under its
  limit; `evicted` hears each entry the bounds push out.
