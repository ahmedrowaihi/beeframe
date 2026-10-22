import { readFileSync } from "node:fs"
import { valueOf } from "beeframe/gen/Testing"
import { type VastAd, vastOf } from "../Vast.ts"

export const fixture = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8")
export const read = (name: string) => valueOf(vastOf(fixture(name)))

export const tagged = <T extends VastAd["kind"]>(ad: VastAd | undefined, tag: T): Extract<VastAd, { readonly kind: T }> => {
  if (ad?.kind !== tag) throw new Error(`expected an ${tag}, read ${ad?.kind}`)
  /** SAFETY: the tag was just checked, and `kind` is what discriminates the union. */
  return ad as Extract<VastAd, { readonly kind: T }>
}

export const inlineOf = (name: string) => tagged(read(name).ads[0], "InLine")
export const wrapperOf = (name: string) => tagged(read(name).ads[0], "Wrapper")
