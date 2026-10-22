const opaqueOf = (tag: string) => (tag.startsWith("W/") ? tag.slice(2) : tag)

/** RFC 9110 13.1.2: `If-None-Match` is `*` or a list of entity-tags, any of which matches `etag` by weak comparison. */
export const notModified = (ifNoneMatch: string | undefined, etag: string | undefined): boolean => {
  if (ifNoneMatch === undefined || etag === undefined) return false
  if (ifNoneMatch.trim() === "*") return true
  const current = opaqueOf(etag)
  return (ifNoneMatch.match(/(?:W\/)?"[^"]*"/g) ?? []).some((tag) => opaqueOf(tag) === current)
}

/** RFC 9110 13.1.5: `If-Range` lets a range through only when it names `etag` by strong comparison; a date never does. */
export const rangeHonoured = (ifRange: string | undefined, etag: string | undefined): boolean =>
  ifRange === undefined || (etag !== undefined && !etag.startsWith("W/") && ifRange.trim() === etag)
