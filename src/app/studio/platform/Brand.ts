import pkg from "beeframe/package.json" with { type: "json" }

/** The product a host serves as: the OpenAPI title and the telemetry service. The host reads it from its own package.json. */
export interface Brand {
  readonly name: string
  readonly version: string
  readonly description: string
}

/** Brands the OpenAPI info and telemetry as `beeframe`, for a host that has no brand of its own. */
export const BRAND: Brand = { name: pkg.name, version: pkg.version, description: pkg.description }
