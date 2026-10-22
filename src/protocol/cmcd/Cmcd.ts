import { bytesOfBase64 } from "beeframe/base/Bytes"
import type { Json } from "beeframe/base/Json"

export type CmcdData = Record<string, Json>

const charset = (chars: string) => {
  const table = new Uint8Array(128)
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = 1
  return table
}
const LOWER = "abcdefghijklmnopqrstuvwxyz"
const ALPHA = LOWER + LOWER.toUpperCase()
const DIGIT = "0123456789"
const KEY_START = charset(`${LOWER}*`)
const KEY = charset(`${LOWER}${DIGIT}_-.*`)
const TOKEN_START = charset(`${ALPHA}*`)
const TOKEN = charset(`${ALPHA}${DIGIT}!#$%&'*+-.^_\`|~:/`)

const TAB = 9, SP = 32, DQUOTE = 34, LPAREN = 40, RPAREN = 41, COMMA = 44, MINUS = 45, DOT = 46
const ZERO = 48, NINE = 57, COLON = 58, SEMI = 59, EQ = 61, QUESTION = 63, AT = 64, BACKSLASH = 92

interface Cursor {
  readonly src: string
  at: number
}

/**
 * RFC 8941 §4.2.2 dictionary, or null when the value fails to parse (§4.2: ignore the whole field).
 * Strings also accept non-ASCII (CTA-5004-B §3.3 bodies are UTF-8); `@` dates follow RFC 9651.
 */
export function parseCmcd(text: string): CmcdData | null {
  const cur: Cursor = { src: text, at: 0 }
  while (cur.src.charCodeAt(cur.at) === SP) cur.at++
  const dict: CmcdData = {}
  while (cur.at < cur.src.length) {
    const key = parseKey(cur)
    if (key === undefined) return null
    let member: Json | undefined
    if (cur.src.charCodeAt(cur.at) === EQ) {
      cur.at++
      member = cur.src.charCodeAt(cur.at) === LPAREN ? parseInnerList(cur) : parseItem(cur)
    } else {
      member = withParams(cur, true)
    }
    if (member === undefined) return null
    dict[key] = member
    skipOws(cur)
    if (cur.at === cur.src.length) return dict
    if (cur.src.charCodeAt(cur.at) !== COMMA) return null
    cur.at++
    skipOws(cur)
    if (cur.at === cur.src.length) return null
  }
  return dict
}

function skipOws(cur: Cursor) {
  let c = cur.src.charCodeAt(cur.at)
  while (c === SP || c === TAB) c = cur.src.charCodeAt(++cur.at)
}

function parseKey(cur: Cursor): string | undefined {
  const start = cur.at
  if (KEY_START[cur.src.charCodeAt(cur.at)] !== 1) return undefined
  do cur.at++
  while (KEY[cur.src.charCodeAt(cur.at)] === 1)
  return cur.src.slice(start, cur.at)
}

function parseItem(cur: Cursor): Json | undefined {
  const bare = parseBare(cur)
  return bare === undefined ? undefined : withParams(cur, bare)
}

function withParams(cur: Cursor, value: Json): Json | undefined {
  if (cur.src.charCodeAt(cur.at) !== SEMI) return value
  const params = parseParams(cur)
  return params === undefined ? undefined : { value, params }
}

function parseParams(cur: Cursor): CmcdData | undefined {
  const params: CmcdData = {}
  while (cur.src.charCodeAt(cur.at) === SEMI) {
    cur.at++
    while (cur.src.charCodeAt(cur.at) === SP) cur.at++
    const key = parseKey(cur)
    if (key === undefined) return undefined
    let value: Json | undefined = true
    if (cur.src.charCodeAt(cur.at) === EQ) {
      cur.at++
      value = parseBare(cur)
      if (value === undefined) return undefined
    }
    params[key] = value
  }
  return params
}

function parseInnerList(cur: Cursor): Json | undefined {
  cur.at++
  const items: Array<Json> = []
  while (cur.at < cur.src.length) {
    while (cur.src.charCodeAt(cur.at) === SP) cur.at++
    if (cur.src.charCodeAt(cur.at) === RPAREN) {
      cur.at++
      if (cur.src.charCodeAt(cur.at) !== SEMI) return items
      const params = parseParams(cur)
      if (params === undefined) return undefined
      return { value: items.map((item) => item instanceof Object && "params" in item ? item : { value: item }), params }
    }
    const item = parseItem(cur)
    if (item === undefined) return undefined
    items.push(item)
    const c = cur.src.charCodeAt(cur.at)
    if (c !== SP && c !== RPAREN) return undefined
  }
  return undefined
}

function parseBare(cur: Cursor): Json | undefined {
  const c = cur.src.charCodeAt(cur.at)
  if (c === MINUS || (c >= ZERO && c <= NINE)) return parseNumber(cur, false)
  if (c === DQUOTE) return parseString(cur)
  if (TOKEN_START[c] === 1) return parseToken(cur)
  if (c === QUESTION) return parseBoolean(cur)
  if (c === COLON) return parseBytes(cur)
  if (c === AT) return parseDate(cur)
  return undefined
}

function parseNumber(cur: Cursor, integerOnly: boolean): number | undefined {
  const negative = cur.src.charCodeAt(cur.at) === MINUS
  if (negative) cur.at++
  let c = cur.src.charCodeAt(cur.at)
  if (!(c >= ZERO && c <= NINE)) return undefined
  let whole = 0
  let digits = 0
  while (c >= ZERO && c <= NINE) {
    if (++digits > 15) return undefined
    whole = whole * 10 + c - ZERO
    c = cur.src.charCodeAt(++cur.at)
  }
  let value = whole
  if (c === DOT) {
    if (integerOnly || digits > 12) return undefined
    let fraction = 0
    let scale = 1
    c = cur.src.charCodeAt(++cur.at)
    while (c >= ZERO && c <= NINE) {
      if ((scale *= 10) > 1000) return undefined
      fraction = fraction * 10 + c - ZERO
      c = cur.src.charCodeAt(++cur.at)
    }
    if (scale === 1) return undefined
    value = (whole * scale + fraction) / scale
  }
  return negative && value !== 0 ? -value : value
}

function parseString(cur: Cursor): string | undefined {
  let start = ++cur.at
  let out = ""
  while (cur.at < cur.src.length) {
    const c = cur.src.charCodeAt(cur.at)
    if (c === DQUOTE) return out + cur.src.slice(start, cur.at++)
    if (c === BACKSLASH) {
      const next = cur.src.charCodeAt(cur.at + 1)
      if (next !== DQUOTE && next !== BACKSLASH) return undefined
      out += cur.src.slice(start, cur.at)
      start = ++cur.at
    } else if (c < SP || c === 127) {
      return undefined
    }
    cur.at++
  }
  return undefined
}

function parseToken(cur: Cursor): string {
  const start = cur.at
  do cur.at++
  while (TOKEN[cur.src.charCodeAt(cur.at)] === 1)
  return cur.src.slice(start, cur.at)
}

function parseBoolean(cur: Cursor): boolean | undefined {
  const c = cur.src.charCodeAt(++cur.at)
  cur.at++
  if (c === ZERO + 1) return true
  return c === ZERO ? false : undefined
}

function parseBytes(cur: Cursor): Json | undefined {
  const end = cur.src.indexOf(":", ++cur.at)
  if (end === -1) return undefined
  const bytes = bytesOfBase64(cur.src.slice(cur.at, end))
  cur.at = end + 1
  return bytes === undefined ? undefined : Object.fromEntries(bytes.entries())
}

function parseDate(cur: Cursor): string | null | undefined {
  cur.at++
  const seconds = parseNumber(cur, true)
  if (seconds === undefined) return undefined
  const date = new Date(seconds * 1000)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function cmcdQueryOf(url: string): string | null {
  const query = url.indexOf("?")
  const hash = url.indexOf("#")
  if (query === -1 || (hash !== -1 && hash < query)) return null
  return new URLSearchParams(hash === -1 ? url.slice(query + 1) : url.slice(query + 1, hash)).get("CMCD")
}

function merged(data: CmcdData | null, field: string | null | undefined): CmcdData | null {
  const parsed = field === null || field === undefined ? null : parseCmcd(field)
  if (parsed === null) return data
  return data === null ? parsed : Object.assign(data, parsed)
}

/** Query, then the CMCD-Object, -Request, -Session, -Status shards: a later field's key wins; a field that fails to parse is ignored. */
export function cmcdFromRequest(url: string, headers: Readonly<Record<string, string>>): CmcdData | null {
  let object, request, session, status: string | undefined
  for (const name in headers) {
    const lower = name.toLowerCase()
    if (lower === "cmcd-object") object = headers[name]
    else if (lower === "cmcd-request") request = headers[name]
    else if (lower === "cmcd-session") session = headers[name]
    else if (lower === "cmcd-status") status = headers[name]
  }
  const data = merged(merged(merged(merged(merged(null, cmcdQueryOf(url)), object), request), session), status)
  return data !== null && Object.keys(data).length > 0 ? data : null
}

/** CTA-5004-B §3.3 names `application/cmcd`; `text/cmcd` is CTA-5004-A's. */
export const EVENT_CONTENT_TYPES: ReadonlyArray<string> = ["application/cmcd", "text/cmcd"]

export function isEventContentType(contentType: string | null): boolean {
  if (contentType === null) return false
  const end = contentType.indexOf(";")
  return EVENT_CONTENT_TYPES.includes((end === -1 ? contentType : contentType.slice(0, end)).trim().toLowerCase())
}

/** A record that fails to parse is dropped alone: CTA-5004-B §6 ignores invalid values. */
export function recordsOf(body: string): Array<CmcdData> {
  const records: Array<CmcdData> = []
  for (let start = 0; start <= body.length;) {
    const lf = body.indexOf("\n", start)
    const end = lf === -1 ? body.length : lf
    const record = body.slice(start, end).trim()
    const data = record.length > 0 ? parseCmcd(record) : null
    if (data !== null) records.push(data)
    start = end + 1
  }
  return records
}
