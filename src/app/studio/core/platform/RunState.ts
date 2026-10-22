import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { isAbsent } from "./Folders.ts"

/** Where each proxied run's working state is saved, as text by key: a host may keep it in any store it already has. */
export interface RunState {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

/** Lost with the process. */
export const memoryRunState = (): RunState => {
  const held = new Map<string, string>()
  return {
    get: async (key) => held.get(key),
    set: async (key, value) => void held.set(key, value),
    remove: async (key) => void held.delete(key)
  }
}

/** A file per key under `dir`, each written beside its name and renamed, so a restart finds each run as it left it. */
export const fileRunState = (dir: string): RunState => {
  const fileOf = (key: string) => join(dir, encodeURIComponent(key))
  return {
    get: (key) => readFile(fileOf(key), "utf8").catch((cause) => (isAbsent(cause) ? undefined : Promise.reject(cause))),
    set: async (key, value) => {
      await mkdir(dir, { recursive: true })
      const partial = `${fileOf(key)}.${process.pid}.partial`
      await writeFile(partial, value)
      await rename(partial, fileOf(key))
    },
    remove: (key) => rm(fileOf(key), { force: true })
  }
}
