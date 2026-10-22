import type { Finding, Metrics } from "beeframe/spec/sessions/Domain"
import { document, row, table, text } from "../platform/Html.ts"
import { metricRows } from "../sessions/Page.ts"
import { type Run, type Scenario, watchPathOf } from "beeframe/spec/scenarios/Domain"

export const renderScenario = (
  scenario: Scenario,
  runs: ReadonlyArray<{ readonly run: Run; readonly metrics: Metrics; readonly findings: ReadonlyArray<Finding> }>
): string =>
  document(
    `scenario ${scenario.id}`,
    `<h1>scenario ${text(scenario.name || scenario.id)}</h1>` +
      `<p>${text(scenario.id)}</p><pre>${text(JSON.stringify(scenario.spec, null, 2))}</pre>` +
      `<h2>Runs</h2>` +
      table(
        ["run", "created", "metrics", "findings"],
        runs.map(({ findings, metrics, run }) =>
          row([
            `<a href="${text(watchPathOf(encodeURIComponent(run.id)))}">${text(run.id)}</a>`,
            text(new Date(run.createdAt).toISOString()),
            metricRows(metrics).map(([name, value]) => text(`${name}: ${value}`)).join("<br>"),
            text(findings.length)
          ])
        ),
        "no runs yet"
      )
  )
