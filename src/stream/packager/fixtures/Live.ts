import type { LiveChannel } from "../LiveSource.ts"

/** A live channel of `channel`'s index, edge and target, every segment `seg-<n>` and its init `init`, pushed at 1, no parts, no score, never heard from; any of them overridden. */
export const liveChannelOf = (channel: Pick<LiveChannel, "index" | "edge" | "target"> & Partial<LiveChannel>): LiveChannel => ({
  partTarget: 0,
  heardAt: null,
  keyOf: (_, n) => `seg-${n}`,
  initKeyOf: () => "init",
  pushedAtOf: () => 1,
  qualityOf: () => null,
  initPushedAtOf: () => 1,
  partialOf: () => undefined,
  partsOf: () => [],
  ...channel
})
