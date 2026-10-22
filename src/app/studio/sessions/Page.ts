import { type Json } from "beeframe/base/Json"
import { decode, json, optional, string, struct } from "beeframe/schema/Schema"
import { scenarioPagePathOf } from "beeframe/spec/scenarios/Domain"
import { isError } from "beeframe/studio/findings/Timeline"
import { document, row, table, text } from "../platform/Html.ts"
import type { CmcdData, Detail, Metrics, ServedRequest, TimelineEntry } from "beeframe/spec/sessions/Domain"

const ms = (value: number) => `${Math.round(value)}ms`
const notMeasured = "not measured"

export const metricRows = (m: Metrics): ReadonlyArray<readonly [string, string]> => [
  ["startup", m.initialStartupTime === null ? notMeasured : `${ms(m.initialStartupTime)} (from ${m.startupFrom})`],
  [
    "rebuffers",
    m.playbackStallCount === null || m.playbackStallDuration === null ? notMeasured : `${m.playbackStallCount} (${ms(m.playbackStallDuration)})`
  ],
  ["playing", m.playingDuration === null ? notMeasured : ms(m.playingDuration)],
  ["rebuffer ratio", m.rebufferRatio === null ? notMeasured : `${(m.rebufferRatio * 100).toFixed(2)}%`],
  ["failure", m.failure ?? "none"],
  ["bitrate switches", m.renditionSwitches === null ? notMeasured : String(m.renditionSwitches)],
  ["errors", m.errors.map((e) => e.code).join(", ") || "none"]
]

const Item = struct({ value: json, params: optional(json) })

const cmcdValue = (value: Json | undefined): string => {
  if (value === undefined) return "undefined"
  if (Array.isArray(value)) return value.map(cmcdValue).join(" ")
  const item = decode(Item, value)
  if (item.ok) return cmcdValue(item.value.value)
  const text = decode(string, value)
  return text.ok ? text.value : JSON.stringify(value)
}

const requestDetail = ({ cmcd, faults, file, method }: ServedRequest) => {
  let detail = `${method} ${file}`
  for (const fault of faults) detail += ` · fault ${JSON.stringify(fault)}`
  if (cmcd?.bl !== undefined) detail += ` · bl=${cmcdValue(cmcd.bl)}`
  if (cmcd?.br !== undefined) detail += ` · br=${cmcdValue(cmcd.br)}`
  return detail
}

const CMCD_ORDER = ["sta", "pt", "ec", "br", "bl", "cen", "e"]

/** The keys a reader looks for first, then whatever else the record carried, as CMCD spells them. */
const cmcdDetail = (cmcd: CmcdData) => {
  const rank = (key: string) => (CMCD_ORDER.indexOf(key) === -1 ? CMCD_ORDER.length : CMCD_ORDER.indexOf(key))
  return Object.entries(cmcd)
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([key, value]) => `${key}=${cmcdValue(value)}`)
    .join(" ")
}

const entryCells = (entry: TimelineEntry, requests: ReadonlyArray<ServedRequest>): [string, string, string] => {
  if (entry.kind === "request") {
    const request = requests[entry.requestIndex]!
    return [
      "request",
      text(requestDetail(request)),
      `<span class="${request.status >= 400 ? "bad" : ""}">${text(request.status)}</span>`
    ]
  }
  return [
    `<span class="${isError(entry.cmcd) ? "bad" : "state"}">player</span>`,
    text(cmcdDetail(entry.cmcd)),
    ""
  ]
}

export const renderRun = (runId: string, scenarioId: string, detail: Detail): string => {
  const origin = detail.timeline[0]?.at ?? 0
  const relative = (at: number) => text(`+${((at - origin) / 1000).toFixed(3)}s`)
  return document(
    `run ${runId}`,
    `<h1>run ${text(runId)}</h1>` +
      `<p>${detail.requests.length} requests, ${detail.reports.length} reports · ` +
      `<a href="${text(scenarioPagePathOf(encodeURIComponent(scenarioId)))}">scenario ${text(scenarioId)}</a></p>` +
      `<h2>Metrics</h2>` +
      table(["metric", "value"], metricRows(detail.metrics).map(([name, value]) => row([text(name), text(value)])), "") +
      `<h2>Findings</h2>` +
      table(
        ["rule", "when", "player claimed", "origin observed"],
        detail.findings.map((f) =>
          row([`<span class="bad">${text(f.rule)}</span>`, relative(f.at), text(f.claimed), text(f.observed)])
        ),
        "none"
      ) +
      `<h2>Timeline</h2>` +
      table(
        ["time", "kind", "detail", "status"],
        detail.timeline.map((entry) => row([relative(entry.at), ...entryCells(entry, detail.requests)])),
        "nothing recorded yet"
      ),
    `<meta http-equiv="refresh" content="2">`
  )
}
