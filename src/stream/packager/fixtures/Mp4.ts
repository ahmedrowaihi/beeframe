import { hexOf } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { iterateIsobmffBoxes } from "mediabunny"

/** Whether `bytes` holds `needle` anywhere: a box's fourcc, a kid, a tag. */
export const carries = (bytes: Uint8Array, needle: string | Uint8Array) => Buffer.from(bytes).includes(needle)

/** The body of the first `mdat` in `bytes`; empty where there is none. */
export const mdatOf = (bytes: Uint8Array) => {
  for (const box of iterateIsobmffBoxes(bytes)) if (box.type === "mdat") return bytes.subarray(box.start + box.headerSize, box.start + box.size)
  return new Uint8Array()
}

/** An init and its segments as Bento4's `mp4decrypt` writes them clear with `key` as track 1's: an independent decryptor. */
export const mp4decrypted = (bytes: Uint8Array, key: Uint8Array) => {
  const scratch = mkdtempSync(join(tmpdir(), "beeframe-mp4decrypt-"))
  try {
    writeFileSync(join(scratch, "in.mp4"), bytes)
    execFileSync("mp4decrypt", ["--key", `1:${hexOf(key)}`, join(scratch, "in.mp4"), join(scratch, "out.mp4")], { stdio: "ignore" })
    return new Uint8Array(readFileSync(join(scratch, "out.mp4")))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
