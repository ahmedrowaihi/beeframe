import { readFile } from "node:fs/promises"
import { attempt, run } from "beeframe/gen/Gen"
import { Overloaded } from "beeframe/spec/media/Errors"
import { playPagePathOf } from "beeframe/spec/scenarios/Domain"
import type { Core } from "beeframe/studio/core/playback/Playback"
import { page, renderNotFound } from "../platform/Html.ts"
import { declaredResponseOf, type Handled } from "../platform/Router.ts"
import { renderPlay } from "./Page.ts"

/**
 * shaka-player is an optional dependency, so the route responds 404 without it. Its production bundle sends no CMCD
 * play-state events (docs/findings.md), so the debug bundle is served.
 */
const SHAKA_BUNDLE = (() => {
  try {
    return new URL(import.meta.resolve("shaka-player/dist/shaka-player.compiled.debug.js")).pathname
  } catch {
    return null
  }
})()

function* playPage({ builds, scenarios }: Core, id: string, requested: string | null) {
  const found = yield* attempt(scenarios.getRun(id))
  if (!found.ok) return page(renderNotFound("run", id), 404)
  const { stream } = found.value.scenario.spec
  const generated = stream.kind === "generated" ? stream : null
  const { clearKeys } = generated?.drm?.system === "clearkey" ? yield* builds.build(generated) : { clearKeys: {} }
  const chosen = found.value.scenario.format !== "hls" ? "dash" : "hls"
  const format = requested === "hls" || requested === "dash" ? requested : chosen
  return page(renderPlay({ runId: id, format, clearKeys, lowLatency: generated?.live?.lowLatency ?? false }), 200)
}

/** `/harness/shaka.js` and `/runs/:id/play`, the page that plays a run in shaka with CMCD on. */
export const harnessRoutes = (core: Core): ReadonlyArray<Handled> => [
  {
    method: "GET",
    path: "/harness/shaka.js",
    handle: async () =>
      SHAKA_BUNDLE === null
        ? new Response("shaka-player is not installed", { status: 404 })
        : new Response(await readFile(SHAKA_BUNDLE), { headers: { "content-type": "text/javascript; charset=utf-8" } })
  },
  {
    method: "GET",
    path: playPagePathOf(":id"),
    handle: async (request, { id = "" }) => {
      const result = await run(playPage(core, id, new URL(request.url).searchParams.get("format")), request.signal)
      return result.ok ? result.value : declaredResponseOf([Overloaded], result.error)
    }
  }
]
