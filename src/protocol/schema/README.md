# beeframe/schema

A JSON validator with static inference: one schema decodes a value into its type, says where and why it is not
one, and states the JSON Schema it accepts for an OpenAPI document. A struct rejects a key it does not name, a
default fills an absent key, and a tagged union reports the issue of the member its tag names. Pure, with no
dependencies. Part of [beeframe](https://github.com/ahmedrowaihi/beeframe).

```ts
import type { Json } from "beeframe/base/Json"
import { type Infer, between, check, decode, int, jsonSchemaOf, literal, optional, struct, union, withDefault } from "beeframe/schema/Schema"

const Fault = union([
  struct({ kind: literal("status"), status: check(int, between(400, 599)), track: withDefault(literal("video", "audio"), "video") }),
  struct({ kind: literal("delay"), ms: int, segment: optional(int) })
])
type Fault = Infer<typeof Fault>

export const faultOf = (body: Json): Fault | string => {
  const decoded = decode(Fault, body)
  // { kind: "status", status: 200 } fails at ["status"]: "Expected a value between 400 and 599"
  return decoded.ok ? decoded.value : `${decoded.error.path.join(".")}: ${decoded.error.message}`
}

export const document = jsonSchemaOf(Fault) // { anyOf: [{ type: "object", properties: { … }, required: ["kind", "status"], … }, …] }
```

The rest of it: `decodeOrThrow` (for input that cannot be wrong, such as a file this process wrote), `string`, `number`, `boolean`, `json`, `nullOr`, `array`, `nonEmptyArray`, `record` (keyed by any
`string` or by a `literal`'s values, each absent or not), `describe`, `normalize`, and the checks `atLeast`,
`maxLength` (characters or items), `maxProperties`, `unique` and `refine` (`true`, or why not, at a path under the
value if it says one).

Encoding is the identity: a default and a `normalize` leave a value the schema still decodes, so a decoded value is
sent as it is, and `Encoded<S>` is the input `decode` takes.
