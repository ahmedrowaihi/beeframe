import { readFileSync } from "node:fs"
import { join } from "node:path"
import { promised, NEVER } from "beeframe/gen/Gen"
import type { Store } from "beeframe/store/Store"
import { depsOf, type IngestOptions, type Receiver, receiverOver, windowAt, windowOf } from "../Ingest.ts"
import type { ChannelWindow } from "../Window.ts"

/** A file of this folder's fixtures. */
export const bytesOf = (file: string) => new Uint8Array(readFileSync(join(import.meta.dirname, file)))

/**
 * A receiver whose window a test reads as it stands: `windowOf` within `windowRefreshSeconds`, `latestWindowOf` folded
 * through, and `bytesOf` a held object by its key, read under the channel the key names.
 */
export interface TestReceiver extends Receiver {
  readonly windowOf: (channel: string) => Promise<ChannelWindow>
  readonly latestWindowOf: (channel: string) => Promise<ChannelWindow>
  readonly bytesOf: (key: string) => Promise<Uint8Array | undefined>
}

export const testReceiverOf = (options: IngestOptions & { readonly store: Store }): TestReceiver => {
  const deps = depsOf(options)
  const receiver = receiverOver(deps)
  return {
    ...receiver,
    bytesOf: (key) => receiver.liveSourceOf(key.slice(0, key.indexOf("/"))).bytesOf(key),
    windowOf: (channel) => promised(windowOf(deps, channel), NEVER),
    latestWindowOf: (channel) => promised(windowAt(deps, channel), NEVER)
  }
}
