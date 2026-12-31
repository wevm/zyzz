/** Identifies stylesheet output that packages and hosts exchange with the engine. @module */
import type * as Mapping from '@jridgewell/gen-mapping'

/** Identifies the owner of invalid packed stylesheet output. */
export class ConflictError extends Error {
  /** Attaches the contract/source identity to the rendering failure. */
  constructor(
    readonly source: string,
    message: string,
  ) {
    super(message)
  }
  override name = 'Stylesheets.ConflictError'
}

/** Selects module-owned effects when the host loads source dependencies separately. */
export const entry = Symbol('stylesheet entry')

/** Independently shared packed sections for hosts that load source modules separately. */
export const packed = Symbol('packed stylesheets')

/** Reset stylesheet shared independently of authored contributions and layer order. */
export const reset = Symbol('reset stylesheet')

/** Combined CSS with the assets and owners its placeholders name. */
export type Rendered = {
  /** Portable asset targets keyed by emitted URL placeholder. */
  readonly assets: Readonly<Record<string, string>>
  /** Ordered stylesheet text. */
  readonly css: string
  /** Source map to the authored contributions. */
  readonly map: Mapping.EncodedSourceMap
  /** Trusted source or contract owner of each asset placeholder. */
  readonly owners: Readonly<Record<string, string>>
}

/** One packed resource with stable source ownership for development updates. */
export type Resource = Rendered & { readonly id: string }
