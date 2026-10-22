/**
 * MediaTailor's ADS interaction log event types this client emits: each VAST or VMAP request and its raw response, a
 * Wrapper followed (`VAST_REDIRECT`), a response that cannot be read or holds no ad, each VAST error code reported
 * through `<Error>` URIs (`VAST_ERROR`), a break filled or left unfilled as it settles, a VPAID ad no slate can stand in
 * for, and each error URI fired or not. Beside them, beeframe's own: each creative conformed or not, a bumper that
 * cannot be read, an asset list that cannot be decided, and a `DEFECT`, a throw in background work.
 */
export type AdsEvent =
  | { readonly type: "MAKING_ADS_REQUEST"; readonly url: string; readonly document: "VAST" | "VMAP" }
  | { readonly type: "VAST_RESPONSE" | "VMAP_RESPONSE"; readonly url: string; readonly body: string }
  | { readonly type: "VAST_REDIRECT"; readonly url: string }
  | { readonly type: "ERROR_ADS_IO" | "ERROR_ADS_RESPONSE_PARSE"; readonly url: string; readonly error: string }
  | { readonly type: "EMPTY_VAST_RESPONSE"; readonly url: string }
  | { readonly type: "VAST_ERROR"; readonly code: number; readonly urls: ReadonlyArray<string> }
  | { readonly type: "FILLED_AVAIL"; readonly at: number; readonly duration: number; readonly filled: number; readonly ads: number }
  | { readonly type: "FILLED_OVERLAY_AVAIL"; readonly at: number; readonly overlays: number }
  | { readonly type: "WARNING_NO_ADVERTISEMENTS"; readonly at: number; readonly duration: number }
  | { readonly type: "WARNING_VPAID_AD_DROPPED"; readonly vastAdId: string | null }
  | { readonly type: "BEACON_FIRED"; readonly url: string }
  | { readonly type: "ERROR_FIRING_BEACON_FAILED"; readonly url: string; readonly error: string }
  | { readonly type: "CREATIVE_CONFORMED"; readonly url: string; readonly key: string }
  | { readonly type: "ERROR_CONFORMING_CREATIVE" | "ERROR_READING_BUMPER"; readonly url: string; readonly error: string }
  | { readonly type: "ERROR_ASSET_LIST"; readonly id: string; readonly error: string }
  | { readonly type: "DEFECT"; readonly error: string }

export const NO_ADS_EVENTS = (_event: AdsEvent) => {}
