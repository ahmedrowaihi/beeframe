# beeframe/studio/core

[beeframe](https://github.com/ahmedrowaihi/beeframe) without a transport: scenarios and runs, fault-injecting playback of generated and proxied streams, ad stitching, and each run's timeline, metrics and findings, as plain constructors over [`beeframe/gen`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/gen#readme). `beeframe/studio` puts HTTP in front of it; embed it to serve playback from anything else.

```sh
npm install beeframe
```

Core encodes through `beeframe/encoder`, so it also needs `@mediabunny/server` at the alias `beeframe`' `peerDependencies` name (`npm:@ahmedrowaihi/mediabunny-server@<version>`).

```ts
import { run } from "beeframe/gen/Gen"
import { coreOf } from "beeframe/studio/core/playback/Playback"
import { coreOptionsAt } from "beeframe/studio/core/platform/Options"
import { ScenarioSpec } from "beeframe/spec/media/Spec"
import { decodeOrThrow } from "beeframe/schema/Schema"

/** Runs and scenarios are folders under `dataDir`: no database, no driver. */
const core = coreOf(coreOptionsAt({ dataDir: "./data", assetsDir: "./assets", cacheDir: "./cache" }))
const spec = decodeOrThrow(ScenarioSpec, { stream: { kind: "generated" }, faults: [{ kind: "status", status: 503, segment: 2 }] })

const created = await run(core.scenarios.create(spec), AbortSignal.timeout(60_000))
if (created.ok) {
  const master = await core.playback.fetch(new Request(`http://localhost/play/${created.value.run.id}/master.m3u8`))
  const detail = await run(core.sessions.detail(created.value.run.id), AbortSignal.timeout(5_000))
  console.log(master.status, detail.ok ? detail.value.requests.length : detail.error._tag)
}
await core.close()
```

`coreOf(options)` wires every service once: `scenarios`, `sessions`, `builds`, `upstream`, `playlists` and `playback`, each an object whose methods return a `Gen` that `run` drives under a signal; `close` saves run state and stops the media workers. A host that wires its own pieces calls the constructors underneath — `mediaBuildsOf(media)` or `buildsOf(media, encoderOf(media, worker), worker)` (`mediaWorkersOf(media)` or `INLINE_MEDIA_WORKER`), `playlistsOf(options, remoteOf(options.proxy, options.listedMax, clock, nodeSend(options.proxy)), builds)`, `scenariosOf`, `sessionsOf` and `playbackOf(services)`, or `coreWith(options, builds, stop)` for every service over builds of its own — and `testCoreOf(options)` packages `long.mp4` on the calling thread with no encode.

`playback.fetch` takes a web `Request` for `/play/<runId>/<path>` on any host and returns a web `Response`. A refusal is a response, every request is recorded against the run, and it rejects only when `request.signal` aborts. Its body errors only when a proxied upstream cuts it midway: end the connection then, not the body.

Generated streams are encoded by `beeframe/encoder` and packaged by `beeframe/packager` on worker threads (`mediaWorkersOf`, structured-clone messages, an aborted request cancelled on its thread), which require the mediabunny fork they alias (see their READMEs). Core reads no environment: every constructor takes `CoreOptions`, and `coreOptionsAt({ dataDir, assetsDir, cacheDir })` gives every limit its default over the folders you name. Spread it and override what you decide — `{ ...coreOptionsAt(paths), runState: fileRunState("./data/state"), proxy: { ...PROXY_DEFAULTS, allowHosts: ["127.0.0.1"] } }`. `clock` is every time core reads or sleeps on (`SYSTEM_CLOCK`, or gen's `testClock`), and `runState` where each proxied run's working state is saved: `memoryRunState()`, `fileRunState(dir)`, or any `RunState` over a store a host already has. Each field is documented on `CoreOptions`, `MediaOptions` (`media`) and proxy's `ProxyOptions` (`proxy`); [`beeframe/studio`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/app/studio#readme) reads them from its environment under the names it lists.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

MIT.
