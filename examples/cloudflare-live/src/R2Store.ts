import type { Expect, Store } from "beeframe/store/Store"

/** The four methods of a Workers R2 binding this store calls: a put whose `onlyIf` fails resolves `null`. */
export interface R2Bucket {
  get(key: string): Promise<{ readonly httpEtag: string; arrayBuffer(): Promise<ArrayBuffer> } | null>
  put(key: string, value: Uint8Array | string, options?: R2PutOptions): Promise<object | null>
  delete(key: string): Promise<void>
  list(options: R2ListOptions): Promise<{ readonly objects: ReadonlyArray<{ readonly key: string }>; readonly truncated: boolean; readonly cursor?: string }>
}

export interface R2PutOptions {
  readonly onlyIf: Headers
}

export interface R2ListOptions {
  readonly prefix: string
  readonly cursor?: string
}

const conditionOf = (expect: Expect): R2PutOptions | undefined => {
  if (expect === "any") return undefined
  return { onlyIf: new Headers(expect === "absent" ? { "if-none-match": "*" } : { "if-match": expect.version }) }
}

/** beeframe's `Store` over an R2 bucket: the version is the object's `httpEtag`, a write a conditional put. */
export const r2Store = (bucket: R2Bucket): Store => ({
  read: async (key) => {
    const object = await bucket.get(key)
    return object === null ? { bytes: undefined, version: null } : { bytes: new Uint8Array(await object.arrayBuffer()), version: object.httpEtag }
  },
  write: async (key, value, expect) => (await bucket.put(key, value, conditionOf(expect))) !== null,
  remove: (key) => bucket.delete(key),
  keys: async (prefix) => {
    const keys: Array<string> = []
    let cursor: string | undefined
    do {
      const page = await bucket.list(cursor === undefined ? { prefix } : { prefix, cursor })
      keys.push(...page.objects.map(({ key }) => key))
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor !== undefined)
    return keys
  }
})
