/** What a key holds, and the version that holding has: both `undefined`/`null` when the key is absent. */
export interface Held {
  readonly bytes: Uint8Array | undefined
  readonly version: string | null
}

/**
 * What a write requires of what is already there: `absent` creates, a version replaces exactly that
 * holding, `any` overwrites. Every store worth running can express it, which is why it is in the contract.
 */
export type Expect = "any" | "absent" | { readonly version: string }

/** A store's own failure, which every method rejects with. */
export class StoreFailed extends Error {
  override readonly name = "StoreFailed"
}

/**
 * The state several instances share. The contract every implementation keeps, and all a caller may rely on:
 *
 * - `write` is a compare-and-set: it returns `false` when `expect` was not met — a refusal, not a failure:
 *   the caller reads again and applies its change to what is there now.
 * - Under one key, two holdings with different bytes never share a version, not even across a `remove`;
 *   the same bytes may (a bucket's version is its `ETag`).
 * - After `remove` the key is absent: `read` holds nothing and an `absent` write creates it. Removing an
 *   absent key succeeds.
 * - A `read` or `keys` after a `write` or `remove` returned sees it.
 * - `keys(prefix)` is every key that starts with `prefix`, whole, in no stated order.
 *
 * A failure of the store itself is a rejection. A deployment owns this: four methods and a compare-and-set
 * rule, so Redis, DynamoDB, a filesystem or a table you already have is an object of four async methods and
 * not a fork. `memoryStore` keeps it to one process and `beeframe/store/BucketStore` is the same port over a
 * bucket — neither is the only choice.
 */
export interface Store {
  read(key: string): Promise<Held>
  write(key: string, value: Uint8Array | string, expect: Expect): Promise<boolean>
  remove(key: string): Promise<void>
  keys(prefix: string): Promise<ReadonlyArray<string>>
}

/** One process, nothing installed. The version is a count of every write the store has taken. */
export const memoryStore = (): Store => {
  const held = new Map<string, { bytes: Uint8Array; version: number }>()
  const sorted: Array<string> = []
  const firstAtOrAfter = (key: string) => {
    let low = 0
    let high = sorted.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (sorted[middle]! < key) low = middle + 1
      else high = middle
    }
    return low
  }
  let writes = 0
  return {
    read: async (key) => {
      const found = held.get(key)
      return found === undefined ? { bytes: undefined, version: null } : { bytes: found.bytes, version: String(found.version) }
    },
    write: async (key, value, expect) => {
      const found = held.get(key)
      if (!allows(expect, found === undefined ? null : String(found.version))) return false
      if (found === undefined) sorted.splice(firstAtOrAfter(key), 0, key)
      held.set(key, { bytes: encoded(value), version: ++writes })
      return true
    },
    remove: async (key) => {
      if (held.delete(key)) sorted.splice(firstAtOrAfter(key), 1)
    },
    keys: async (prefix) => {
      const under: Array<string> = []
      for (let at = firstAtOrAfter(prefix); at < sorted.length && sorted[at]!.startsWith(prefix); at++) under.push(sorted[at]!)
      return under
    }
  }
}

const allows = (expect: Expect, version: string | null): boolean => {
  if (expect === "any") return true
  if (expect === "absent") return version === null
  return expect.version === version
}

const encoder = new TextEncoder()

const encoded = (value: Uint8Array | string): Uint8Array => (value instanceof Uint8Array ? value : encoder.encode(value))

/** What a key holds as text, or `undefined` when it holds nothing. */
export const textIn = ({ bytes }: Held): string | undefined => (bytes === undefined ? undefined : new TextDecoder().decode(bytes))
