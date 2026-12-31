/**
 * Defines the source extraction error apart from `Source`, so hosts report it without loading the
 * authoring code that decodes extracted definitions.
 * @module
 */
import type * as Source from '../Source.js'

/** Aggregated source diagnostics; no partial result is returned. */
export class ExtractError extends Error {
  /** Freezes source diagnostics in source order. */
  constructor(diagnostics: readonly Source.Diagnostic[]) {
    const ordered = [...diagnostics].sort((a, b) => a.start - b.start)

    super(
      ordered
        .map((item) => `${item.source}:${item.start}: ${item.message}`)
        .join('\n'),
    )
    this.diagnostics = Object.freeze(
      ordered.map((item) => Object.freeze({ ...item })),
    )
  }
  /** Immutable source failures. */
  readonly diagnostics: readonly Source.Diagnostic[]
  /** Stable namespaced error identifier. */
  override name = 'Source.ExtractError'
}
