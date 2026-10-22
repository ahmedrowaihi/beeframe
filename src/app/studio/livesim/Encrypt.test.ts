import { NEVER } from "beeframe/gen/Gen"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { iterateIsobmffBoxes, parsePsshBoxContents, psshContentsOffset } from "mediabunny"
import { SYSTEM_ID } from "beeframe/packager/drm/Domain"
import { type BundleSpec, Manifests } from "./Bundle.ts"
import { bundleOf } from "./Package.ts"
import { RING } from "./Encrypt.ts"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { StreamSpec } from "beeframe/spec/media/Spec"

const asset = (name: string) => join(process.env.REPOSITORY_ROOT!, "assets", name)

const specOf = (fields: Encoded<typeof StreamSpec>) => decodeOrThrow(StreamSpec, fields)


const KID = Buffer.from(RING[0].kid)

/** PlayReady names a kid as a GUID, whose first three fields are little-endian. */
const guidOf = (kid: Buffer) => Buffer.from([kid[3]!, kid[2]!, kid[1]!, kid[0]!, kid[5]!, kid[4]!, kid[7]!, kid[6]!, ...kid.subarray(8)])

const namesKid = (box: Uint8Array) =>
  Buffer.from(box).includes(KID) || new TextDecoder("utf-16le").decode(box).includes(guidOf(KID).toString("base64"))

const psshIn = (name: string, bytes: Uint8Array) => {
  if (!/\.(m4s|mp4)$/.test(name)) return undefined
  const moov = [...iterateIsobmffBoxes(bytes)].find(({ type }) => type === "moov")
  if (moov === undefined) return undefined
  return [...iterateIsobmffBoxes(bytes, moov.start + moov.headerSize, moov.start + moov.size)]
    .filter(({ type }) => type === "pssh")
    .map(({ size, start }) => bytes.subarray(start, start + size))
}

describe("protectionOf, through bundleOf", { timeout: 120_000 }, () => {
  it(
    "writes the pssh its manifest signals into every init, segmented or in one file",
    async () => {
      for (const addressing of ["segmented", "byterange-indexed"] as const) {
        const bundled = (drm: Omit<NonNullable<BundleSpec["drm"]>, "keys">) =>
          bundleOf(specOf({ addressing, drm: { ...drm, keys: "single" } }), [asset("long.mp4")], NEVER)
        for (const system of ["clearkey", "widevine", "playready"] as const) {
          for (const scheme of ["cenc", "cbcs"] as const) {
            const out = new Map([...(await bundled({ system, scheme })).files].map(([name, { bytes }]) => [name, bytes]))
            const mpd = new TextDecoder().decode(out.get(Manifests.dash))
            const inits = [...out].flatMap(([name, bytes]) => {
              const boxes = psshIn(name, bytes)
              return boxes === undefined ? [] : [[name, boxes] as const]
            })
            assert.isNotEmpty(inits, `${addressing}: no file carries a moov`)
            for (const [name, boxes] of inits) {
              const at = `${addressing} ${system} ${scheme} ${name}`
              assert.lengthOf(boxes, 1, at)
              const box = boxes[0]!
              assert.strictEqual(parsePsshBoxContents(box.subarray(psshContentsOffset(box))).systemId, SYSTEM_ID[system].replaceAll("-", ""), at)
              assert.isTrue(namesKid(box), `${at}: the pssh names no kid`)
              assert.include(mpd, Buffer.from(box).toString("base64"), `${at}: the MPD signals another pssh`)
            }
          }
        }
        for (const [name, { bytes }] of (await bundled({ system: "fairplay", scheme: "cbcs" })).files) assert.isEmpty(psshIn(name, bytes) ?? [], `${addressing} fairplay ${name}`)
      }
    }
  )
})
