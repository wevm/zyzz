/**
 * Reads the imports and stylesheet signals of modules before a graph holds them.
 * @module
 */
import * as Engine from '../../web/internal/Engine.js'
import * as Results from './Results.js'

/** What a host needs to know of one module to link and select it. */
export type Module = {
  /** Whether the module may contribute shared rules, such as `global` or keyframes. */
  readonly contributes: boolean
  /** Literal specifiers of dynamic imports, in source order. */
  readonly dynamic: readonly string[]
  /**
   * Static imports and re-exports that remain at runtime, in source order, as the specifier and
   * the statement's start and end.
   */
  readonly imports: readonly (readonly [string, number, number])[]
  /** Whether an object key interpolates an expression, as selectors of style definitions do. */
  readonly interpolates: boolean
  /** End of the directive prologue, or 0 without directives. */
  readonly prologue: number
}

/**
 * Scans modules in one call. Text that fails to parse yields what precedes the error.
 * @param sources - Module text keyed by portable identity, whose extension selects the grammar.
 * @returns One record per identity.
 */
export function modules(
  sources: Readonly<Record<string, string>>,
): Readonly<Record<string, Module>> {
  // JSON text never holds a raw NUL, so sources follow one and cross without escaping.
  const texts: string[] = []

  function encode(source: string): string | 1 {
    if (source.includes('\0')) return source

    texts.push(source)
    return 1
  }

  const input = JSON.stringify({
    modules: Object.fromEntries(
      Object.entries(sources).map(([id, source]) => [id, encode(source)]),
    ),
  })

  return Results.decode<{ readonly modules: Record<string, Module> }>(
    Engine.call('source.scan', `${input}\0${texts.join('\0')}`),
  ).modules
}
