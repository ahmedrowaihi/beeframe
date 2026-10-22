/**
 * Whether the protocol `beeframe/ingest` keeps on a `Store` holds against a real object store, which is what a
 * fake cannot show: `BucketStore`'s compare-and-set, versions, removal and paged listing, one record number
 * created once, and receivers over one bucket — through compaction's snapshot, `at` and records — losing no push.
 *
 * Needs an S3-compatible store on `CB_S3_ENDPOINT` (default `http://127.0.0.1:42333`) with the bucket
 * `CB_S3_BUCKET` already created. One is a container away:
 *
 * ```
 * docker network create cb-net
 * docker run -d --name cb-rustfs --network cb-net -p 42333:9000 \
 *   -e RUSTFS_ACCESS_KEY=cbtest -e RUSTFS_SECRET_KEY=cbtestsecret rustfs/rustfs:latest
 * curl -X PUT --aws-sigv4 "aws:amz:us-east-1:s3" -u cbtest:cbtestsecret http://127.0.0.1:42333/cb-verify
 * ```
 *
 * The last check needs the same bucket reachable through a fault injector, so that the AWS client meets
 * a slow socket and a reset one rather than a `Store` that returns a failure. `CB_TOXIPROXY` is its
 * control API and `CB_S3_THROUGH` the endpoint it listens on:
 *
 * ```
 * docker run -d --name cb-toxi --network cb-net -p 8474:8474 -p 42334:42334 ghcr.io/shopify/toxiproxy:latest
 * curl -X POST http://127.0.0.1:8474/proxies \
 *   -d '{"name":"bucket","listen":"0.0.0.0:42334","upstream":"cb-rustfs:9000","enabled":true}'
 * ```
 */
import { COMPACT_EVERY, INGEST_DEFAULTS, type PushFailure, type Receiver, receiverOf } from "beeframe/ingest/Ingest"
import { WHOLE_WINDOW } from "beeframe/ingest/Live"
import { AwsClient } from "aws4fetch"
import { decodeOrThrow, int, json, struct } from "beeframe/schema/Schema"
import { bucketStore } from "beeframe/store/BucketStore"
import { textIn } from "beeframe/store/Store"
import { check, summary } from "./harness.ts"
import { ingestFixture, segmentBytes } from "./publisher.ts"

/** The store the two commands in this file's header start. It is this harness's own fixture, not a guess. */
const FIXTURE = {
  endpoint: "http://127.0.0.1:42333",
  bucket: "cb-verify",
  accessKeyId: "cbtest",
  secretAccessKey: "cbtestsecret"
}

/** `CB_S3_ENDPOINT`, `CB_S3_BUCKET`, `CB_S3_KEY` and `CB_S3_SECRET` point the same run at somebody else's bucket. */
const at = {
  ...FIXTURE,
  ...Object.fromEntries(
    Object.entries({
      endpoint: process.env.CB_S3_ENDPOINT,
      bucket: process.env.CB_S3_BUCKET,
      accessKeyId: process.env.CB_S3_KEY,
      secretAccessKey: process.env.CB_S3_SECRET
    }).filter(([, value]) => value !== undefined)
  )
}

const signer = new AwsClient({ accessKeyId: at.accessKeyId, secretAccessKey: at.secretAccessKey, service: "s3", region: "us-east-1", retries: 3 })
/** `aws4fetch` sends a `Request`'s body as empty and answers 200, so the request is handed over as a URL and its bytes. */
const signed = async (request: Request) =>
  signer.fetch(request.url, { method: request.method, headers: request.headers, body: request.body === null ? null : await request.arrayBuffer() })
const storeAt = (endpoint: string) => bucketStore({ endpoint, bucket: at.bucket, prefix: "", fetch: signed })

const bucket = storeAt(at.endpoint)

/** One receiver over the bucket, with the retention a check wants: nothing evicted reads as a push that went missing. */
const receiversWith = (windowSeconds: number) => () => receiverOf({ ...INGEST_DEFAULTS, windowSeconds, windowBytes: 2 ** 40, store: bucket })

/** An init every later push depends on: one refused fails the check here rather than as segments the window never lists. */
const pushedTo = (on: Receiver, path: string, file: string) => on.put(path, ingestFixture(file), null)

/** Read through, as the log stands: every push the channel took, and the keys of `v0`'s segments. */
const heldOf = async (on: Receiver, channel: string) => {
  const latest = await on.liveSourceOf(channel).latestWindow()
  const listed = latest.listed(WHOLE_WINDOW)
  const keys = listed?.index.renditions.find(({ id }) => id === "v0")?.segments.map(({ n }) => listed.keyOf("v0", n)!) ?? []
  return { pushes: latest.revision, keys }
}

/**
 * Segment `n` of a channel, timed where it belongs. Reusing one body unrebased makes a timeline that
 * sawtooths back to zero, which a receiver reads — correctly — as a publisher restarting its encoder.
 */
const segmentPushedTo = (on: Receiver, channel: string, n: number) =>
  on.put(`${channel}/v0/${n}.cmfv`, segmentBytes(n), null).then((value) => ({ ok: true, value }) as const, (error: PushFailure) => ({ ok: false, error }) as const)

const versionOf = async (key: string) => (await bucket.read(key)).version

const inBatchesOf = async (size: number, keys: ReadonlyArray<string>, each: (key: string) => Promise<boolean | void>) => {
  for (let at = 0; at < keys.length; at += size) await Promise.all(keys.slice(at, at + size).map(each))
}

await check("the bucket keeps the port's compare-and-set, its versions and its removal", async () => {
  const key = `probe/${Date.now()}`
  const created = await bucket.write(key, "one", "absent")
  const again = await bucket.write(key, "two", "absent")
  const first = await versionOf(key)
  const replaced = await bucket.write(key, "two", { version: first! })
  const stale = await bucket.write(key, "six", { version: first! })
  await bucket.remove(key)
  const gone = await versionOf(key)
  const recreated = await bucket.write(key, "six", "absent")
  const last = await versionOf(key)
  await bucket.remove(key)
  return [
    created && !again && replaced && !stale && gone === null && recreated && last !== first,
    `create ${created}, create again ${again}, replace ${replaced}, stale replace ${stale}, removed ${gone === null}, ` +
    `created again ${recreated} under a new version ${last !== first}`
  ]
})

await check("two receivers taking one record number: exactly one creates it", async () => {
  const key = `ingest-window/race-${Date.now()}/r/1`
  const won = await Promise.all([bucket.write(key, "a", "absent"), bucket.write(key, "b", "absent")])
  await bucket.remove(key)
  return [won.filter(Boolean).length === 1, `${won.filter(Boolean).length} of 2 created it`]
})

await check("a listing longer than one page lists every key", async () => {
  const under = `listing-${Date.now()}/`
  const keys = Array.from({ length: 1_050 }, (_, n) => `${under}${n}`)
  await inBatchesOf(32, keys, (key) => bucket.write(key, "", "any"))
  const listed = await bucket.keys(under)
  await inBatchesOf(32, keys, (key) => bucket.remove(key))
  return [new Set(listed).size === keys.length && keys.every((key) => listed.includes(key)), `${listed.length} of ${keys.length} listed`]
})

/**
 * What a compacted channel holds on the bucket: a snapshot that decodes, `at` at or past it, and no record at or
 * below `at`, since compaction removes what it folded and a record there is in no window.
 */
const Folded = struct({ at: int, window: json })

const compactedOn = async (channel: string) => {
  const prefix = `ingest-window/${channel}/`
  const snapshot = textIn(await bucket.read(`${prefix}snapshot`))
  const at = Number(textIn(await bucket.read(`${prefix}at`)))
  const records = (await bucket.keys(`${prefix}r/`)).map((key) => Number(key.slice(key.lastIndexOf("/") + 1)))
  const folded = snapshot === undefined ? Number.NaN : decodeOrThrow(Folded, JSON.parse(snapshot)).at
  return {
    sound: folded > 0 && at >= folded && records.every((n) => n > at),
    detail: `snapshot at ${folded}, at ${at}, records ${Math.min(...records)}..${Math.max(...records)}`
  }
}

await check("receivers over one bucket, objects and window alike, lose no push they accepted", async () => {
  const channel = `two-${Date.now()}`
  /**
   * Both halves on the bucket: the pushed objects and the channel's log, each record created `absent` through
   * `BucketStore`'s conditional writes. Nothing is in a process, which is
   * what a deployment behind a load balancer actually looks like. The retention is an hour so that
   * nothing is evicted: a segment the window dropped for age would read as a push that went missing.
   */
  const receiver = receiversWith(60 * 60)

  /** The sweep the read-back loop was measured against, so the two are comparable at the same contention. */
  const swept: Array<string> = []
  let sound = true
  for (const writers of [4, 8, 16]) {
    const on = `${channel}-${writers}`
    const receivers = Array.from({ length: writers }, () => receiver())
    await pushedTo(receivers[0]!, `${on}/v0/init.cmfv`, "v0-init.cmfv")
    const outcomes: Array<{ readonly ok: boolean }> = []
    for (const round of [1, 2, 3, 4, 5]) {
      outcomes.push(...await Promise.all(
        receivers.map((each, index) => segmentPushedTo(each, on, round * receivers.length + index))
      ))
    }
    /** Read through, not from this process's mirror: durability is a claim about the bucket, not about a copy. */
    const accepted = outcomes.filter((each) => each.ok).length
    const kept = (await heldOf(receivers[0]!, on)).keys.length
    swept.push(`${writers} writers: ${accepted} accepted, ${kept} kept, ${outcomes.length - accepted} refused`)
    /** Every push accepted is a push the window holds, and a conditional write refuses none of them. */
    if (accepted !== kept || accepted !== outcomes.length) sound = false
  }
  return [sound, swept.join("; ")]
})

/**
 * The shallow sweep never crosses a compaction, and compaction is where the log shape can lose a reader:
 * a snapshot is written and then the records it folded are removed, so a reader holding a base the log
 * no longer backs has a stretch neither it nor the bucket can name. In process that is a unit test; here
 * it races real latency, real listings and real conditional writes.
 */
await check("a channel deep enough to compact several times loses no push, and a cold reader reads it whole", async () => {
  const receiver = receiversWith(6 * 60 * 60)

  const channel = `deep-${Date.now()}`
  const writers = 8
  const rounds = 25
  const receivers = Array.from({ length: writers }, () => receiver())
  await pushedTo(receivers[0]!, `${channel}/v0/init.cmfv`, "v0-init.cmfv")
  const outcomes: Array<{ readonly ok: boolean }> = []
  const started = Date.now()
  for (let round = 1; round <= rounds; round++) {
    outcomes.push(...await Promise.all(
      receivers.map((each, index) => segmentPushedTo(each, channel, round * receivers.length + index))
    ))
  }
  const perPush = (Date.now() - started) / outcomes.length
  const accepted = outcomes.filter((each) => each.ok).length

  /** A process that has never seen this channel: it reads the snapshot compaction left and folds the tail. */
  const cold = receiver()
  const coldStarted = Date.now()
  const window = await heldOf(cold, channel)
  const coldMs = Date.now() - coldStarted
  const kept = window.keys.length
  const compactions = Math.floor(window.pushes / COMPACT_EVERY)
  const compacted = await compactedOn(channel)
  return [
    accepted === outcomes.length && kept === accepted && compacted.sound,
    `${writers} writers, ${outcomes.length} pushes (${accepted} accepted, ${kept} kept) across ~${compactions} compactions, ` +
    `${perPush.toFixed(0)} ms a push; a cold reader folded the channel whole in ${coldMs} ms; ${compacted.detail}`
  ]
})

/**
 * What only the real client can be tested on: a socket that is slow, and one that is reset while a request
 * is in flight. A `Store` that returns a failure never exercises SigV4 retries, a half-sent body, or a
 * connection pool holding a dead socket — and those are what a bucket does on a bad afternoon.
 */
await check("the AWS client over a slow and resetting socket loses no push it accepted", async () => {
  const control = process.env.CB_TOXIPROXY ?? "http://127.0.0.1:8474"
  const through = process.env.CB_S3_THROUGH ?? "http://127.0.0.1:42334"
  const toxics = `${control}/proxies/bucket/toxics`
  /** One toxiproxy toxic: what to spoil, in which direction, and how often. */
  interface Toxic {
    readonly type: "latency" | "reset_peer"
    readonly stream: "upstream" | "downstream"
    readonly toxicity?: number
    readonly attributes: Readonly<Record<string, number>>
  }
  const spoil = async (body: Toxic) => {
    const response = await fetch(toxics, { method: "POST", body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`${toxics} returned ${response.status}: ${await response.text()}`)
    /** SAFETY: toxiproxy responds to a created toxic with its own record, and `name` is how one is deleted again. */
    return (await response.json() as { readonly name: string }).name
  }
  const named: Array<string> = []
  try {
    /** Half a second each way, jittered: a bucket under load, not a broken one. */
    named.push(await spoil({ type: "latency", stream: "downstream", attributes: { latency: 120, jitter: 80 } }))
    named.push(await spoil({ type: "latency", stream: "upstream", attributes: { latency: 120, jitter: 80 } }))
    /** One connection in eight is cut while it is being used, which is what a client's retry path is for. */
    named.push(await spoil({ type: "reset_peer", stream: "downstream", toxicity: 0.125, attributes: { timeout: 0 } }))

    const bucketThrough = storeAt(through)
    const receiver = () => receiverOf({ ...INGEST_DEFAULTS, windowSeconds: 60 * 60, windowBytes: 2 ** 40, store: bucketThrough })

    const channel = `toxic-${Date.now()}`
    const receivers = Array.from({ length: 4 }, () => receiver())
    await pushedTo(receivers[0]!, `${channel}/v0/init.cmfv`, "v0-init.cmfv")
    const accepted: Array<string> = []
    let refused = 0
    for (let round = 1; round <= 5; round++) {
      const outcomes = await Promise.all(receivers.map(async (on, index) => {
        const n = round * receivers.length + index
        return [`${channel}/v0/${n}.cmfv`, await segmentPushedTo(on, channel, n)] as const
      }))
      for (const [name, outcome] of outcomes) {
        if (outcome.ok) accepted.push(name)
        else refused += 1
      }
    }

    /** Read with the toxics gone: the question is what the log holds, not what a reset read can see. */
    await Promise.all(named.splice(0).map((name) => fetch(`${toxics}/${name}`, { method: "DELETE" })))
    const reading = receiversWith(60 * 60)()
    const kept = (await heldOf(reading, channel)).keys
    const lost = accepted.filter((name) => !kept.includes(name))
    return [
      lost.length === 0 && new Set(kept).size === kept.length,
      `${accepted.length} accepted, ${refused} refused, ${kept.length} kept; ` +
      `${lost.length === 0 ? "none accepted was lost" : `LOST ${lost.join(", ")}`}`
    ]
  } finally {
    await Promise.all(named.map((name) => fetch(`${toxics}/${name}`, { method: "DELETE" }).catch(() => undefined)))
  }
})

process.exit(summary("verify-store") ? 0 : 1)
