import { STUDIO_DEFAULTS, studio } from "beeframe/studio/platform/Http"
import { messageOf } from "beeframe/base/Result"

try {
  const running = await studio(STUDIO_DEFAULTS)
  const { port } = await running.listen().catch((error: Error) => {
    throw new Error(`${error.message}. PORT=<another port> pnpm dev serves elsewhere.`)
  })
  console.log(`Listening on http://localhost:${port}`)
  process.once("SIGINT", () => void running.close().then(() => process.exit(0)))
} catch (error) {
  console.error(messageOf(error))
  process.exit(1)
}
