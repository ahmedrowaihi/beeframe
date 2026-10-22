/** A segment's bytes never change under one name. */
export const IMMUTABLE = "public, max-age=31536000, immutable"

export const NO_STORE = "no-store"

export const manifestCache = (maxAgeSeconds: number): string => `public, max-age=${maxAgeSeconds}`

/** Half the target duration, one second for a low-latency playlist, at least one second, and never served stale past it. */
export const liveManifestCache = (targetSeconds: number, lowLatency: boolean): string =>
  `public, max-age=${lowLatency ? 1 : Math.max(1, Math.floor(targetSeconds / 2))}, stale-while-revalidate=0`
