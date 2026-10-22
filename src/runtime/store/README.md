# beeframe/store

The state several instances of an origin share, behind one port. `read` returns what a key holds **and
the version it holds it at**; `write` states what it requires of what is already there. Implementations:
memory (`memoryStore()`), and an S3-compatible bucket (`beeframe/store/BucketStore`, [below](#over-a-bucket)).
Every method returns a promise, and a failure of the store is a rejection.

```ts
import { memoryStore, type Store } from "beeframe/store/Store"

/** Read, change, write back — and `false` when another writer got in first, so the caller reads again. */
const bumped = async (store: Store, key: string) => {
  const held = await store.read(key)
  const next = `${(held.bytes?.length ?? 0) + 1}`
  return store.write(key, next, held.version === null ? "absent" : { version: held.version })
}

export const once = bumped(memoryStore(), "counter")
```

## The version is in the contract

Most of what an origin holds is written under its own name and never read back to be changed: a pushed
object, a serialized manifest, a probed descriptor. Those take `"any"`. Two cases are not:

- a document two writers both change — a live channel's window — which takes the version it was read at,
  and is told `false` when another writer got there first;
- a key that must be created once and then never replaced, which takes `"absent"`.

A store whose contract has no version forces a second port beside it for exactly those cases, and then
every host wires two ports over one store. Every store worth running can express it: a counter in
memory, `UPDATE … WHERE revision = ?` in SQLite, `WATCH` in Valkey, `If-Match` on a bucket.

`write` returning `false` is a **refusal, not a failure**: the caller reads again and applies its change
to what is there now. A failure of the store itself is a rejection; `StoreFailed` is the one this package's stores
reject with, and a caller reads whatever a host's store rejects with by its message.

What a caller may rely on, and all of it, as `Store`'s own comment states it:

- `write` is a compare-and-set against `expect`;
- under one key, two holdings with different bytes never share a version, not even across a `remove` (the same bytes
  may: a bucket's version is its `ETag`), so a version is a validator a response can carry;
- after `remove` the key is absent, and an `absent` write creates it again; removing an absent key succeeds;
- a `read` or `keys` after a `write` or `remove` returned sees it;
- `keys(prefix)` is every key under the prefix, whole, in no stated order.

## Bringing your own

The port is four methods and the contract above: `write` returns `false` when `expect` was not met, and the
caller reads again rather than retrying blindly. Anything that can do a conditional write satisfies it.

```ts
import type { Store } from "beeframe/store/Store"

const redisStore: Store = {
  read: async (key) => /* { bytes, version } */,
  write: async (key, value, expect) => /* true, or false when the key's version is not what `expect` states */,
  remove: async (key) => /* ... */,
  keys: async (prefix) => /* ... */
}
```

`memoryStore` and `bucketStore` are two adapters, not the two choices. Each call of `memoryStore()` is a new store, so where
two consumers in one process must share one — a receiver and the origin's `Minted` keys, say — make it once and pass
the same value to each.

## Over a bucket

`beeframe/store/BucketStore` is the `Store` over an S3-compatible bucket: the state several receivers or
origins share, so that over one bucket they serve as one.

```ts
import { bucketStore } from "beeframe/store/BucketStore"

/** Your fetch, signed however your deployment signs: `aws4fetch`, an R2 binding, or plain `fetch` for a bucket that needs no signature. */
declare const signer: { fetch(url: string, init: RequestInit): Promise<Response> }

/** `aws4fetch` sends a `Request`'s body as empty and still answers 200: hand it the URL and the bytes. */
const signed = async (request: Request) =>
  signer.fetch(request.url, { method: request.method, headers: request.headers, body: request.body === null ? null : await request.arrayBuffer() })

const bucket = bucketStore({
  endpoint: "https://s3.eu-central-1.amazonaws.com",
  bucket: "my-origin",
  prefix: "",
  fetch: signed
})

/**
 * A write against the version it was read at: `false` when another writer got there first. Whatever
 * takes a `Store` — `beeframe/ingest`'s receiver, `beeframe/packager/drm`'s `Minted` — takes this one
 * where it would have taken `memoryStore()`.
 */
const { version } = await bucket.read("ingest-window/ch1/snapshot")
export const written = await bucket.write("ingest-window/ch1/snapshot", "{}", version === null ? "absent" : { version })
```

A listing pages to its end, a thousand keys a response; a bucket that hands back a continuation token it already
gave rejects with `StoreFailed`, since that listing would never end.

Every request goes through the `fetch` you pass, so signing, credentials (IAM roles, STS, SSO), timeouts and
retries are yours. Every request is safe to repeat: a conditional `PUT` that landed answers a repeat with `412`.

### Conditional writes

Why the port carries a version is [above](#the-version-is-in-the-contract). On a
bucket it is a conditional `PutObject`: `If-None-Match` (August 2024) for `"absent"` and `If-Match` (November
2024) for a version, which is the object's `ETag`. A receiver that lost a race is told so and applies its push to
what is there now, rather than discovering afterwards that it overwrote someone.

It does **not** fence. Two publishers of one channel are both authoritative — a MediaLive `STANDARD`
channel pushes both its pipelines — so a receiver that lost a race retries rather than being shut out.
[`docs/production-origin.md`](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md)
records what ownership would buy and why this origin has not taken it.

### Measured

`pnpm verify-store` runs these against a real bucket rather than a fake, since latency, listing and
conditional writes are exactly what a fake cannot tell you about:

| writers on one channel | accepted | held by the window | refused |
| --- | --- | --- | --- |
| 4 | 20 | 20 | 0 |
| 8 | 40 | 40 | 0 |
| 16 | 80 | 80 | 0 |

No push was ever accepted and then missing.

### Options

`bucketStore(options)` takes a `BucketOptions`.

| option | meaning |
| --- | --- |
| `endpoint` | the service root without the bucket, e.g. `https://s3.eu-central-1.amazonaws.com` |
| `bucket` | the bucket |
| `prefix` | a prefix every key is written under, so one bucket may hold more than one deployment; `""` for none |
| `fetch` | `(request: Request) => Promise<Response>`, through which every request is sent |

### A client that is not a fetch

The AWS SDK v3's `S3Client`, or any store at all, is the `Store` port written directly. S3's conditional
writes carry the port's `expect`:

```ts
const conditionOf = (expect: Expect) => {
  if (expect === "any") return {}
  if (expect === "absent") return { IfNoneMatch: "*" }
  return { IfMatch: expect.version }
}

const store: Store = {
  read: async (key) => {
    try {
      const got = await s3.send(new GetObjectCommand({ Bucket, Key: key }))
      return { bytes: await got.Body!.transformToByteArray(), version: got.ETag! }
    } catch (error) {
      if (error instanceof NoSuchKey) return { bytes: undefined, version: null }
      throw error
    }
  },
  write: async (key, value, expect) => {
    try {
      await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: value, ...conditionOf(expect) }))
      return true
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412) return false
      throw error
    }
  },
  remove: async (key) => {
    await s3.send(new DeleteObjectCommand({ Bucket, Key: key }))
  },
  keys: async (prefix) => {
    const keys: Array<string> = []
    for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket, Prefix: prefix })) {
      if (page.Contents !== undefined) keys.push(...page.Contents.map(({ Key }) => Key!))
    }
    return keys
  }
}
```

Docs: [the production origin](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md).

MIT.
