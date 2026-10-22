import { type Json } from "beeframe/base/Json"
import { type Result } from "beeframe/base/Result"
import { join } from "node:path"
import { TaggedError } from "beeframe/gen/Gen"
import { type Schema, array, atLeast, between, check, decode, int, literal } from "beeframe/schema/Schema"
import { Rule } from "beeframe/spec/sessions/Domain"
import { DELAY_MS_MAX } from "beeframe/spec/media/Spec"
import { type CoreOptions, coreOptionsAt } from "beeframe/studio/core/platform/Options"
import { fileRunState } from "beeframe/studio/core/platform/RunState"
import { IDLE_TIMEOUT_MS } from "./Node.ts"

/** The largest request body the studio reads; a scenario spec and a CMCD event batch are far smaller. */
export const BODY_BYTES = 1024 * 1024

export class ConfigError extends TaggedError("ConfigError")<{ readonly error: string; readonly variable: string }> {}

/** What the studio reads from its environment; every library under it takes these values as arguments. */
export interface ServerConfig {
  /** `0` listens on any free port, which `listen` states. */
  readonly port: number
  /** A socket idle this long is closed; longer than `DELAY_MS_MAX`, the longest a delay fault holds a response open. */
  readonly idleTimeoutMs: number
  /** Base of the playback URLs the API hands out; `null` takes it from the request's own Host, as a shared host must. */
  readonly publicUrl: string | null
  /** A request body larger than this is refused with 413. */
  readonly bodyBytes: number
  /** Where run traces are exported over OTLP/HTTP: `OTEL_EXPORTER_OTLP_ENDPOINT` under `OTEL_TRACES_EXPORTER=otlp`, else `null`. */
  readonly otlpEndpoint: string | null
  readonly core: CoreOptions
}

export type Environment = { readonly [name: string]: string | undefined }

const MS_PER = new Map([["milli", 1], ["millis", 1], ["second", 1000], ["seconds", 1000], ["minute", 60_000], ["minutes", 60_000], ["hour", 3_600_000], ["hours", 3_600_000]])

const DURATION = /^(\d+(?:\.\d+)?)\s*([a-z]+)$/

const listOf = (text: string) => text.split(",").map((each) => each.trim()).filter((each) => each !== "")

const POSITIVE = check(int, atLeast(1))

/**
 * The studio's settings from `env`, each absent one its library's stated default. Counts are integers, durations
 * text such as `15 seconds` or `500 millis`; a value that does not parse throws `ConfigError`, naming it.
 */
export const serverConfigOf = (env: Environment): ServerConfig => {
  const text = (name: string, fallback: string) => env[name] ?? fallback
  const parsed = <A>(name: string, fallback: A, read: (given: string) => Result<A, string>): A => {
    const given = env[name]
    if (given === undefined) return fallback
    const value = read(given.trim())
    if (!value.ok) throw new ConfigError({ error: `${name}=${given}: ${value.error}`, variable: name })
    return value.value
  }
  const schema = <A>(rule: Schema<A>, input: (given: string) => Json) => (given: string): Result<A, string> => {
    const decoded = decode(rule, input(given))
    return decoded.ok ? decoded : { ok: false, error: decoded.error.message }
  }
  const numeric = (rule: Schema<number>) => schema(rule, (given) => (given === "" ? Number.NaN : Number(given)))
  const count = (name: string, fallback: number) => parsed(name, fallback, numeric(POSITIVE))
  const millis = (name: string, fallback: number, least = 1) => parsed(name, fallback, (given): Result<number, string> => {
    const [, amount, unit] = DURATION.exec(given) ?? []
    const per = unit === undefined ? undefined : MS_PER.get(unit)
    if (per === undefined) return { ok: false, error: "Expected a duration such as `15 seconds` or `500 millis`" }
    const ms = Number(amount) * per
    return ms >= least ? { ok: true, value: ms } : { ok: false, error: `Expected at least ${least} ms` }
  })
  const defaults = coreOptionsAt({ dataDir: text("DATA_DIR", "./data"), assetsDir: text("ASSETS_DIR", "./assets"), cacheDir: text("CACHE_DIR", "./cache") })
  const { media, proxy } = defaults
  const runState = parsed("RUN_STATE", "memory", schema(literal("memory", "disk"), (given) => given))
  const core: CoreOptions = {
    dataDir: defaults.dataDir,
    analysedRows: count("ANALYSED_ROWS", defaults.analysedRows),
    clock: defaults.clock,
    random: defaults.random,
    runState: runState === "disk" ? fileRunState(join(defaults.dataDir, "state")) : defaults.runState,
    runStatesKept: count("RUN_STATES_KEPT", defaults.runStatesKept),
    runStatesStored: count("RUN_STATES_STORED", defaults.runStatesStored),
    runStateSaveEveryMs: millis("RUN_STATE_SAVE_EVERY", defaults.runStateSaveEveryMs),
    runMappingsKept: count("RUN_MAPPINGS_KEPT", defaults.runMappingsKept),
    listingsKept: count("LISTINGS_KEPT", defaults.listingsKept),
    inbandLeadSeconds: count("INBAND_LEAD_SECONDS", defaults.inbandLeadSeconds),
    runAdsKept: count("RUN_ADS_KEPT", defaults.runAdsKept),
    localKeysKept: count("LOCAL_KEYS_KEPT", defaults.localKeysKept),
    runsCached: count("RUNS_CACHED", defaults.runsCached),
    stitchInspectTimeoutMs: millis("STITCH_INSPECT_TIMEOUT", defaults.stitchInspectTimeoutMs),
    stitchSpliceTimeoutMs: millis("STITCH_SPLICE_TIMEOUT", defaults.stitchSpliceTimeoutMs),
    breaksInBuffer: count("BREAKS_IN_BUFFER", defaults.breaksInBuffer),
    horizon: count("SEGMENT_HORIZON", defaults.horizon),
    listedMax: count("LISTED_MAX", defaults.listedMax),
    templatesKept: count("TEMPLATES_KEPT", defaults.templatesKept),
    datesKept: count("DATES_KEPT", defaults.datesKept),
    findingsWindowMs: millis("FINDINGS_WINDOW", defaults.findingsWindowMs),
    findingsToleranceMs: millis("FINDINGS_TOLERANCE", defaults.findingsToleranceMs),
    findingsFrozenMs: millis("FINDINGS_FROZEN", defaults.findingsFrozenMs),
    silencedFindings: parsed("SILENCED_FINDINGS", defaults.silencedFindings, schema(array(Rule), listOf)),
    media: {
      assetsDir: media.assetsDir,
      cacheDir: media.cacheDir,
      mediaWorkers: count("MEDIA_WORKERS", media.mediaWorkers),
      cacheBytes: count("CACHE_BYTES", media.cacheBytes),
      concurrentBuilds: count("CONCURRENT_BUILDS", media.concurrentBuilds),
      queuedBuilds: count("QUEUED_BUILDS", media.queuedBuilds),
      requestsPerWorker: count("REQUESTS_PER_WORKER", media.requestsPerWorker),
      encodesCached: count("ENCODES_CACHED", media.encodesCached)
    },
    proxy: {
      allowHosts: listOf(text("PROXY_ALLOW_HOSTS", "")).map((host) => host.replace(/^\[|\]$/g, "")),
      maxRedirects: parsed("PROXY_MAX_REDIRECTS", proxy.maxRedirects, numeric(check(int, atLeast(0)))),
      playlistBytes: count("PROXY_PLAYLIST_BYTES", proxy.playlistBytes),
      headersTimeoutMs: millis("PROXY_HEADERS_TIMEOUT", proxy.headersTimeoutMs),
      playlistTimeoutMs: millis("PROXY_PLAYLIST_TIMEOUT", proxy.playlistTimeoutMs),
      idleTimeoutMs: millis("PROXY_IDLE_TIMEOUT", proxy.idleTimeoutMs),
      classifyTimeoutMs: millis("PROXY_CLASSIFY_TIMEOUT", proxy.classifyTimeoutMs),
      playlistsCached: count("PROXY_PLAYLISTS_CACHED", proxy.playlistsCached),
      initsCached: count("PROXY_INITS_CACHED", proxy.initsCached),
      startsCached: count("PROXY_STARTS_CACHED", proxy.startsCached),
      headBytes: count("PROXY_HEAD_BYTES", proxy.headBytes),
      initBytes: count("PROXY_INIT_BYTES", proxy.initBytes),
      wholeBytes: count("PROXY_WHOLE_BYTES", proxy.wholeBytes),
      masterTtlMs: millis("PROXY_MASTER_TTL", proxy.masterTtlMs)
    }
  }
  return {
    port: parsed("PORT", 41773, numeric(check(int, between(0, 65535)))),
    idleTimeoutMs: millis("SERVER_IDLE_TIMEOUT", IDLE_TIMEOUT_MS, DELAY_MS_MAX + 1),
    publicUrl: env.PUBLIC_URL ?? null,
    bodyBytes: count("BODY_BYTES", BODY_BYTES),
    otlpEndpoint: env.OTEL_TRACES_EXPORTER === "otlp" ? env.OTEL_EXPORTER_OTLP_ENDPOINT ?? null : null,
    core
  }
}
