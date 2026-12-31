/**
 * Defines the native stylesheet compiler's errors apart from its code, so compiler hosts report
 * them without loading it.
 * @module
 */
import type * as StyleSheet from '../StyleSheet.js'

/** Failure to represent the supplied definitions on the native target. */
export class CompileError extends Error {
  /** Copies and freezes diagnostic paths in authored order. */
  constructor(diagnostics: readonly StyleSheet.Diagnostic[]) {
    super(
      diagnostics
        .map(({ message, path }) => `${JSON.stringify(path)}: ${message}`)
        .join('\n'),
    )
    this.diagnostics = Object.freeze(
      diagnostics.map((diagnostic) =>
        Object.freeze({
          ...diagnostic,
          path: Object.freeze([...diagnostic.path]),
        }),
      ),
    )
  }
  /** Target capability failures, including the selected table when relevant. */
  readonly diagnostics: readonly StyleSheet.Diagnostic[]
  /** Stable namespaced error identifier. */
  override name = 'StyleSheet.CompileError'
}

/** Rejected lookup of a precompiled native table. */
export class SelectionError extends Error {
  /** Explains the invalid selection without compiling replacement styles. */
  constructor(message: string) {
    super(message)
  }
  /** Stable namespaced error identifier. */
  override name = 'StyleSheet.SelectionError'
}
