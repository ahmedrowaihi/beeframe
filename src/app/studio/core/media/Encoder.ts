import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdir, rename, rm } from "node:fs/promises"
import { findPackageJSON } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Gen, attempt, memo, tryWait } from "beeframe/gen/Gen"
import { decode, type Infer, string, struct } from "beeframe/schema/Schema"
import type { MediaOptions } from "../platform/Options.ts"
import { EncodeError } from "beeframe/spec/media/Errors"
import { SOURCES, type SyntheticSource } from "beeframe/encoder/Sources"
import type { MediaWorker, Mezzanine } from "./MediaWorker.ts"
import type { StreamSpec } from "beeframe/spec/media/Spec"
import { messageOf } from "beeframe/base/Result"

type Rendition = StreamSpec["renditions"][number]

const Versioned = struct({ name: string, version: string })
type Versioned = Infer<typeof Versioned>

const installedOf = (specifier: string): Versioned => {
  const found = findPackageJSON(specifier, import.meta.url)
  if (found === undefined) throw new Error(`${specifier} is not installed, and the studio's encoder needs it`)
  const { name, version } = JSON.parse(readFileSync(found, "utf8"))
  const versioned = decode(Versioned, { name, version })
  if (!versioned.ok) throw new Error(`${found} states no name and version: ${versioned.error.message}`)
  return versioned.value
}

/** beeframe's own encoder as a digest of its modules, read from `src` or `dist` alike, so a change to it is a new address too. */
const encoderCodeOf = (): Versioned => {
  const folder = dirname(fileURLToPath(import.meta.resolve("beeframe/encoder/Encode")))
  const digest = createHash("sha256")
  for (const file of readdirSync(folder).filter((name) => /\.(ts|js)$/.test(name) && !/\.test\./.test(name)).sort()) {
    digest.update(file).update(readFileSync(join(folder, file)))
  }
  return { name: "beeframe/encoder", version: digest.digest("hex").slice(0, 16) }
}

/** What writes an encode's bytes: an upgrade of any changes them, so it changes every encode's address. */
const encodersOf = (): ReadonlyArray<Versioned> => [installedOf("mediabunny"), installedOf("@mediabunny/server"), encoderCodeOf()]

/** @internal */
export const encodeKey = (mezzanine: Mezzanine, encoders: ReadonlyArray<Versioned>): string =>
  createHash("sha256").update(JSON.stringify({ encoders, ...mezzanine })).digest("hex").slice(0, 16)

/** Every rung of a 4K ladder comes from the 4K master, or an ABR switch reads as a hard cut. */
const sourceOf = (stream: StreamSpec): SyntheticSource => {
  if (stream.frameRate === "vfr") return "vfr-1080p.mp4"
  if (stream.renditions.includes("2160p")) return "uhd-2160p.mp4"
  return stream.dynamicRange === "sdr" ? "long.mp4" : `${stream.dynamicRange}-720p.mp4`
}

const failed = (cause: unknown) => new EncodeError({ reason: messageOf(cause) })

/** Each file is written beside its final name and renamed, so a file under that name is always whole. */
export interface Encoder {
  /** The mp4 path of one rendition's mezzanine, encoded on first request. */
  mezzanine(stream: StreamSpec, rendition: Rendition): Gen<string, EncodeError>
  /** The path of a source video in `assetsDir`, generated once when it is absent. */
  source(source: SyntheticSource): Gen<string, EncodeError>
}

/** Reads the installed encoders' versions once, here, so importing this module needs neither the optional peer nor a file read. */
export const encoderOf = ({ assetsDir, cacheDir, encodesCached }: MediaOptions, worker: MediaWorker): Encoder => {
  const encodesDir = join(cacheDir, "encodes")
  const encoders = encodersOf()

  function* into(file: string, write: (partial: string) => Gen<void, EncodeError>): Gen<string, EncodeError> {
    if (existsSync(file)) return file
    yield* tryWait(() => mkdir(dirname(file), { recursive: true }), failed)
    const partial = `${file}.${process.pid}.partial`
    let written = false
    try {
      yield* write(partial)
      written = true
    } finally {
      if (!written) yield* attempt(tryWait(() => rm(partial, { force: true }), failed))
    }
    yield* tryWait(() => rename(partial, file), failed)
    return file
  }

  const sources = memo<string, EncodeError>({ capacity: SOURCES.length })
  const encodes = memo<string, EncodeError>({ capacity: encodesCached })

  const source = (name: SyntheticSource) => sources.get(name, () => into(join(assetsDir, name), (partial) => worker.generate(name, partial)))

  return {
    mezzanine: (stream, rendition) => {
      const mezzanine = { codec: stream.codec, frameRate: stream.frameRate, dynamicRange: stream.dynamicRange, rendition, keyFrameInterval: stream.segmentSeconds, source: sourceOf(stream) }
      const key = encodeKey(mezzanine, encoders)
      return encodes.get(key, () =>
        into(join(encodesDir, `${key}.mp4`), function*(partial) {
          yield* worker.transcode(mezzanine, yield* source(mezzanine.source), partial)
        }))
    },
    source
  }
}

/** Serves `long.mp4` untouched for every rendition: packaging without encoding. */
export const testEncoderOf = ({ assetsDir }: Pick<MediaOptions, "assetsDir">): Encoder => ({
  *mezzanine() {
    return `${assetsDir}/long.mp4`
  },
  *source(source) {
    return `${assetsDir}/${source}`
  }
})
