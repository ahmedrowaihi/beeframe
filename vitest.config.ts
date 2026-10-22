import { defineConfig } from "vitest/config"

/**
 * node-av runs every FFmpeg call on libuv's threadpool, four threads unless this says otherwise, and an x264 or x265
 * call parks its thread until the encoder's own threads finish a frame. A file's concurrent encodes then queue behind
 * each other: with four threads held, a 1.2 s clip's encode took 10 s and the whole-intervals test 120. Set here, before
 * the forks start, since libuv reads it once, at a process's first use of the pool.
 */
process.env.UV_THREADPOOL_SIZE ??= "64"

const WALL_CLOCK = ["src/stream/encoder/Live.test.ts", "src/stream/encoder/Encode.test.ts", "src/stream/relay/Relay.test.ts", "tools/conformance/live/Encoded.test.ts"]
const CONFORMANCE = "tools/conformance/"
const ALONE = { fileParallelism: false, sequence: { groupOrder: 1, concurrent: false } }

export default defineConfig({
  test: {
    exclude: ["**/node_modules/**", "**/dist/**"],
    /** Every test that needs a source video or `mp4decrypt` runs: a run without them fails here instead of skipping. */
    globalSetup: [`${import.meta.dirname}/vitest.globalSetup.ts`],
    env: { REPOSITORY_ROOT: import.meta.dirname },
    sequence: { concurrent: true },
    /**
     * The heaviest tests here run in well under a second, but every file shares one machine: a loaded run takes
     * five times as long as an idle one, and vitest's 5 s default then fails them for being slow rather than
     * stuck. Long enough that a real hang still fails, far past anything contention alone can cause.
     */
    testTimeout: 30_000,
    /**
     * `--expose-gc` is a V8 option, which a worker's `execArgv` refuses, so the pool must be forks; and both
     * settings are read here rather than inside a project, where vitest ignores them without saying so.
     */
    pool: "forks",
    execArgv: ["--expose-gc"],
    projects: [
      { extends: true, test: { name: "beeframe", include: ["src/**/*.test.ts"], exclude: [...WALL_CLOCK, "**/node_modules/**", "**/dist/**"] } },
      /**
       * Live encoding asserts against the wall clock (a failover within 1.5 s, a push that never stalls a segment), and
       * sharing the CPU with other files, or with the file's own tests, starved it past those bounds while every test
       * passed alone. These files run after every other group, one at a time, and their tests one at a time.
       */
      { extends: true, test: { name: "beeframe-wall-clock", include: WALL_CLOCK, ...ALONE } },
      { extends: true, root: "examples/ad-stitcher", test: { name: "example-ad-stitcher", include: ["src/**/*.test.ts"] } },
      { extends: true, root: "examples/cdn-edge", test: { name: "example-cdn-edge", include: ["src/**/*.test.ts"] } },
      { extends: true, root: "examples/cloudflare-live", test: { name: "example-cloudflare-live", include: ["src/**/*.test.ts"] } },
      { extends: true, root: "examples/ingest-receiver", test: { name: "example-ingest-receiver", include: ["src/**/*.test.ts"] } },
      { extends: true, root: "examples/origin-in-your-backend", test: { name: "example-origin", include: ["src/**/*.test.ts"] } },
      { extends: true, root: "examples/vod", test: { name: "example-vod", include: ["src/**/*.test.ts"] } },
      /** It publishes with ffmpeg's `-re` and polls to a deadline, so it runs with the wall-clock files. */
      { extends: true, root: "examples/live", test: { name: "example-live", include: ["src/**/*.test.ts"], ...ALONE } },
      {
        extends: true,
        root: CONFORMANCE,
        test: {
          name: "conformance",
          include: ["*.test.ts", "live/*.test.ts"],
          exclude: [...WALL_CLOCK.filter((file) => file.startsWith(CONFORMANCE)).map((file) => file.slice(CONFORMANCE.length)), "**/node_modules/**"]
        }
      }
    ]
  }
})
