export interface Weight<K, V> {
  readonly of: (value: V, key: K) => number
  readonly limit: number
}

export interface Bounds<K, V> {
  readonly capacity: number
  readonly weight?: Weight<K, V> | undefined
  /** Called with each entry the bounds push out, never with one `delete` removes. */
  readonly evicted?: ((key: K, value: V) => void) | undefined
}

/**
 * A `Map` that keeps the `capacity` most recently used keys, and with a `weight` only as many as stay under its
 * limit: a `get` or a `set` makes a key the most recent, and the least recent go first. A value heavier than the
 * whole limit is not kept. A value weighs what it did when it was set. Iteration runs least recent first.
 */
export class Bounded<K, V> extends Map<K, V> {
  readonly #bounds: Bounds<K, V>
  readonly #weights = new Map<K, number>()
  #weighs = 0

  constructor(bounds: Bounds<K, V>) {
    super()
    this.#bounds = bounds
  }

  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined
    const value = super.get(key)!
    super.delete(key)
    super.set(key, value)
    return value
  }

  override set(key: K, value: V): this {
    const { capacity, evicted, weight } = this.#bounds
    const limit = weight?.limit ?? Infinity
    this.delete(key)
    const weighs = weight?.of(value, key) ?? 0
    if (weighs > limit) {
      evicted?.(key, value)
      return this
    }
    super.set(key, value)
    this.#weights.set(key, weighs)
    this.#weighs += weighs
    for (const [oldest, held] of super.entries()) {
      if (this.size <= capacity && this.#weighs <= limit) break
      this.delete(oldest)
      evicted?.(oldest, held)
    }
    return this
  }

  override delete(key: K): boolean {
    this.#weighs -= this.#weights.get(key) ?? 0
    this.#weights.delete(key)
    return super.delete(key)
  }

  override clear(): void {
    this.#weighs = 0
    this.#weights.clear()
    super.clear()
  }
}
