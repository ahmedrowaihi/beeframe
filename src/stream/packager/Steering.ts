/** One CDN serving this origin's media. */
export interface Pathway {
  /** `PATHWAY-ID` in HLS, `@serviceLocation` in DASH: what a steering response names. Stated, not positional, so reordering the list never repoints a client. */
  readonly id: string
  /**
   * Where this pathway serves the paths this origin is handed, `/<stream name>/<file>`, with a trailing
   * slash: a host whose router strips a prefix before the origin puts that prefix here. Empty means
   * this origin's own URLs, so one pathway may be the origin itself with no rewriting at all.
   */
  readonly baseUrl: string
}

/**
 * Content steering: where the same media is fetched from. The origin publishes one manifest naming every pathway and
 * serves no steering request; a steering server moves clients between them.
 */
export interface Steering {
  /** `SERVER-URI` / the `<ContentSteering>` element's value: where a client requests which pathway to use. */
  readonly serverUri: string
  /** In preference order; the first is what a client uses before the server has responded. */
  readonly pathways: ReadonlyArray<Pathway>
}

/** Why a stream cannot be steered between these pathways (fewer than two, a shared id, a base without a trailing slash); empty when it can. */
export const refusalsOf = ({ pathways }: Steering): ReadonlyArray<string> => {
  const refusals: Array<string> = []
  if (pathways.length < 2) refusals.push("one pathway is a base URL, not a choice; state two or more")
  if (new Set(pathways.map(({ id }) => id)).size !== pathways.length) refusals.push("one id per pathway: two pathways state the same id")
  for (const { baseUrl, id } of pathways) {
    if (baseUrl !== "" && !baseUrl.endsWith("/")) refusals.push(`pathway ${id} must end in a slash: it is a prefix, not a file`)
  }
  return refusals
}

/**
 * Where a pathway serves `at` from. `under` is the directory the manifest was requested at (`movie-7/`):
 * a manifest's references are relative to it, so the base alone would drop it. An empty base leaves `at` as is.
 */
export const underPathway = (pathway: Pathway | undefined, under: string, at: string): string =>
  pathway === undefined || pathway.baseUrl === "" ? at : `${pathway.baseUrl}${under}${at}`
