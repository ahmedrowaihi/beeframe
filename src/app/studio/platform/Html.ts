const ENTITIES = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ["\"", "&quot;"],
  ["'", "&#39;"]
])

export const text = (value: string | number) => String(value).replace(/[&<>"']/g, (c) => ENTITIES.get(c) ?? c)

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; margin: 0; padding: 20px; }
  h1 { font-size: 15px; margin: 0 0 2px; word-break: break-all; }
  h2 { font-size: 13px; margin: 22px 0 6px; text-transform: uppercase; letter-spacing: .06em; opacity: .75; }
  table { border-collapse: collapse; margin-top: 4px; }
  th, td { text-align: left; padding: 3px 10px 3px 0; vertical-align: top; }
  th { font-weight: 600; opacity: .6; }
  pre { margin: 0; white-space: pre-wrap; }
  .none { opacity: .55; font-style: italic; }
  .bad { color: #cf222e; font-weight: 600; }
  .state { color: #0969da; }
  tr:nth-child(even) td { background: color-mix(in srgb, currentColor 4%, transparent); }
`

export const document = (title: string, body: string, head = "") =>
  `<!doctype html><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width, initial-scale=1">${head}` +
  `<title>${text(title)}</title><style>${STYLE}</style>${body}`

export const table = (head: ReadonlyArray<string>, rows: ReadonlyArray<string>, empty: string) =>
  rows.length === 0
    ? `<p class="none">${text(empty)}</p>`
    : `<table><tr>${head.map((h) => `<th>${text(h)}</th>`).join("")}</tr>${rows.join("")}</table>`

export const row = (cells: ReadonlyArray<string>) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`

export const renderNotFound = (kind: string, id: string) =>
  document(`no such ${kind}`, `<h1>${text(kind)} ${text(id)}</h1><p class="none">not found</p>`)

export const page = (body: string, status: number): Response =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
