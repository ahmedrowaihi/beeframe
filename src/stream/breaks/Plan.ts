import type { BreakSpec } from "./Domain.ts"

/**
 * One ad break, planned: where it starts, how long of the stream it replaces, how the ad reaches the
 * player, and what is signalled at the splice. Every field is stated — a plan with a field missing is a
 * decision nobody made — and nothing here is a testing concept, so an origin names a plan without
 * installing a scenario contract.
 */
export interface BreakPlan extends BreakSpec {
  /**
   * `overlay` is a non-linear ad the player renders over the content, which plays on beneath it; `creative-signaling`
   * plays nothing, and states the SVTA2053-2 Ad Creative Signaling of an ad spliced over the same seconds.
   */
  readonly delivery: "spliced" | "interstitial" | "interstitial-list" | "overlay" | "creative-signaling"
  readonly signal: "none" | "daterange" | "scte35"
  readonly scte35: {
    readonly command: "splice_insert" | "time_signal"
    readonly hls: ReadonlyArray<"daterange" | "cue" | "oatcls">
  }
}
