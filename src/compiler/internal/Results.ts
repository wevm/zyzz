/**
 * Runs compiler operations in the Rust engine and rebuilds their frozen results and errors.
 * @module
 */
import type * as Mapping from '@jridgewell/gen-mapping'
import * as StyleSheetErrors from '../../react-native/internal/StyleSheetErrors.js'
import * as VariantsErrors from '../../react-native/internal/VariantsErrors.js'
import type * as StyleSheet from '../../react-native/StyleSheet.js'
import * as Css from '../../web/Css.js'
import * as ClassName from '../../web/internal/ClassName.js'
import * as Engine from '../../web/internal/Engine.js'
import * as Wire from '../../web/internal/Wire.js'
import type * as Graph from '../Graph.js'
import * as Native from '../Native.js'
import type * as Source from '../Source.js'
import type * as Transform from '../Transform.js'
import * as Edits from './Edits.js'
import { ExtractError } from './ExtractError.js'
import * as Modules from './Modules.js'
import * as Stylesheets from './Stylesheets.js'

/** A failure as the engine encodes it. */
type Failure = {
  readonly diagnostics?: readonly unknown[] | undefined
  readonly message: string
  readonly name: string
  readonly source?: string | undefined
}

/** One native graph module as the engine encodes it. */
type NativeModule = {
  readonly code: string
  readonly edits: readonly Edits.Edit[]
  readonly map: Mapping.EncodedSourceMap
}

/** A `native.compile` result as the engine encodes it. */
export type NativeOutput = {
  readonly code: string
  readonly edits: readonly Edits.Edit[]
  readonly map: string
  readonly recipes: Readonly<Record<string, unknown>>
}

/** One rendered stylesheet as the engine encodes it. */
type Rendered = {
  readonly assets: Readonly<Record<string, string>>
  readonly css: string
  readonly id?: string | undefined
  readonly map: Mapping.EncodedSourceMap
  readonly owners: Readonly<Record<string, string>>
}

/**
 * A graph result as the engine encodes it. Modules whose output the host last decoded are `0`,
 * `prune` drops every other decoded module, and a web module without code continues in the texts
 * after the JSON. An `edit` of the previous result leaves out unchanged modules, contracts, and
 * dependencies.
 */
export type Output = {
  readonly contracts?: Readonly<Record<string, string>> | undefined
  readonly dependencies?:
    | Readonly<Record<string, readonly string[]>>
    | undefined
  readonly edit?: true | undefined
  readonly modules: Readonly<
    Record<string, Modules.Encoded | NativeModule | Separate | 0>
  >
  readonly packed?: readonly Rendered[] | undefined
  readonly prune?: true | undefined
  readonly reset?: Rendered | undefined
  readonly same?: true | undefined
  readonly shared?: Rendered | undefined
}

/** A web module whose code, stylesheet, maps, and records follow the JSON. */
type Separate = Pick<Modules.Encoded, 'shared' | 'vars'>

/**
 * Runs an engine operation on JSON input.
 * @param operation - Operation name, such as `graph.compile`.
 * @param input - Input data, serialized as JSON.
 * @returns The parsed result.
 * @throws {Source.ExtractError} For source the compiler does not support.
 * @throws {Css.CompileError} For CSS emission failures.
 * @throws {Native.CompileError} For native features outside the static boundary.
 */
export function call<result>(operation: string, input: unknown): result {
  return decode(Engine.call(operation, JSON.stringify(input)))
}

/**
 * Runs `transform.compile`. JSON text never holds a raw NUL, so a string source follows one and
 * crosses without escaping. The engine writes the module's records after one, and they decode
 * when first read.
 * @param input - Options, with the source when it is not a string.
 * @param source - Module text.
 * @returns The output `Transform.compile` returns.
 * @throws {Source.ExtractError} For source the compiler does not support.
 * @throws {Css.CompileError} For CSS emission failures.
 */
export function transform(
  input: unknown,
  source?: string | undefined,
): Transform.compile.ReturnType {
  const json = JSON.stringify(input)
  const text = Engine.call(
    'transform.compile',
    source === undefined ? json : `${json}\0${source}`,
  )
  const split = text.indexOf('\0')

  // Failures write no records, and decoding throws them.
  if (split === -1)
    return Modules.decode(decode<Modules.Encoded>(text), { source })

  return Modules.decode(
    decode<Omit<Modules.Encoded, keyof Modules.Records>>(text.slice(0, split)),
    { records: text.slice(split + 1), source },
  )
}

/**
 * Parses an engine result, throwing the failure it encodes.
 * @param json - The engine's JSON result.
 * @returns The parsed result.
 * @throws {Source.ExtractError} For source the compiler does not support.
 * @throws {Css.CompileError} For CSS emission failures.
 * @throws {Native.CompileError} For native features outside the static boundary.
 */
export function decode<result>(json: string): result {
  const output = JSON.parse(json) as {
    readonly error?: Failure | undefined
  } | null

  if (output?.error) throw failure(output.error)

  return output as result
}

/**
 * Lists each packed stylesheet section's import chain of a library contract, which hosts
 * resolve before compiling the graph.
 * @param contract - Serialized library contract.
 * @param moduleId - Host-resolved identity of the contract's module.
 * @returns One specifier chain per stylesheet section, in section order.
 * @throws {SyntaxError} For malformed contract JSON.
 * @throws {Error} For unsupported or invalid contract metadata.
 */
export function dependencies(
  contract: string,
  moduleId: string,
): readonly (readonly string[])[] {
  return call<{ readonly dependencies: readonly (readonly string[])[] }>(
    'contract.dependencies',
    { contract, moduleId },
  ).dependencies
}

function failure(error: Failure): Error {
  if (error.name === 'Source.ExtractError')
    return new ExtractError(error.diagnostics as readonly Source.Diagnostic[])
  if (error.name === 'Css.CompileError')
    return new Css.CompileError(error.diagnostics as readonly Css.Diagnostic[])
  if (error.name === 'Native.CompileError')
    return new Native.CompileError(error.message)
  if (error.name === 'StyleSheet.CompileError')
    return new StyleSheetErrors.CompileError(
      error.diagnostics as readonly StyleSheet.Diagnostic[],
    )
  if (error.name === 'StyleSheet.SelectionError')
    return new StyleSheetErrors.SelectionError(error.message)
  if (error.name === 'Stylesheets.ConflictError')
    return new Stylesheets.ConflictError(error.source ?? '', error.message)
  if (error.name === 'Variants.CompileError')
    return new VariantsErrors.CompileError(error.message)
  if (error.name === 'SyntaxError') return new SyntaxError(error.message)

  return new Error(error.message)
}

/**
 * Deeply freezes decoded JSON data, giving its objects null prototypes as compiled tables have.
 * @param value - Data parsed from engine JSON.
 * @returns The same data, frozen.
 */
export function frozen(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(frozen))
  if (value === null || typeof value !== 'object') return value

  return Object.freeze(
    Object.assign(
      Object.create(null),
      Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, frozen(entry)]),
      ),
    ),
  )
}

/**
 * Rebuilds a frozen graph result, keeping the decoded module objects the engine reports
 * unchanged.
 * @param text - The engine's result: JSON, and the texts of its web modules after a NUL.
 * @param options - The compiled options, and the state of an incremental compiler.
 * @returns The output `Graph.compile` returns.
 * @throws {Source.ExtractError} For source the compiler does not support.
 * @throws {Css.CompileError} For CSS emission failures.
 * @throws {Native.CompileError} For native features outside the static boundary.
 */
export function graph(
  text: string,
  options: graph.Options,
): Graph.compile.ReturnType {
  const { decoded, previous } = options
  const split = text.indexOf('\0')
  const value = decode<Output>(split === -1 ? text : text.slice(0, split))

  if (value.same) return previous!

  const texts = split === -1 ? [] : text.slice(split + 1).split('\0')
  const sources = options.compile.modules
  let index = 0

  const modules: Record<string, Transform.compile.ReturnType> = value.edit
    ? { ...previous!.modules }
    : {}

  for (const [id, encoded] of Object.entries(value.modules)) {
    const output = (() => {
      if (encoded === 0) return decoded!.get(id)!
      if ('edits' in encoded) return nativeModule(encoded)

      const source = sources[id]
      if ('code' in encoded) return Modules.decode(encoded, { source })

      return Modules.decode(encoded, {
        source,
        texts: {
          code: texts[index++]!,
          css: texts[index++]!,
          cssMap: texts[index++]!,
          map: texts[index++]!,
        },
        // Lean graphs write no records, and their hosts read none.
        records: options.compile[lean] ? undefined : texts[index++]!,
      })
    })()

    modules[id] = output
    decoded?.set(id, output)
  }

  if (value.prune)
    for (const id of decoded!.keys())
      if (!Object.hasOwn(modules, id)) decoded!.delete(id)

  const dependencies = (() => {
    if (!value.dependencies) return previous!.dependencies

    // Parsed records are fresh, so they freeze in place.
    for (const id in value.dependencies) Object.freeze(value.dependencies[id])

    return Object.freeze(
      Object.assign(Object.create(null), value.dependencies),
    ) as Graph.compile.ReturnType['dependencies']
  })()

  return Object.freeze({
    ...(value.reset
      ? { [Stylesheets.reset]: rendered(value.reset) as Stylesheets.Resource }
      : {}),
    ...(value.packed
      ? {
          [Stylesheets.packed]: Object.freeze(
            value.packed.map((resource) => rendered(resource)),
          ) as readonly Stylesheets.Resource[],
        }
      : {}),
    ...(value.shared
      ? {
          sharedCss: value.shared.css,
          sharedCssMap: value.shared.map,
          sharedAssets: Object.freeze(
            Object.assign(Object.create(null), value.shared.assets),
          ),
          sharedAssetOwners: Object.freeze(
            Object.assign(Object.create(null), value.shared.owners),
          ),
        }
      : {}),
    contracts: value.contracts
      ? Object.freeze(value.contracts)
      : previous!.contracts,
    dependencies,
    modules: Object.freeze(modules),
  }) as Graph.compile.ReturnType
}

/** Graph result decoding inputs. */
export declare namespace graph {
  /** What the engine compiled, and what an incremental compiler decoded before. */
  type Options = {
    /** Options of this compilation. */
    readonly compile: Graph.compile.Options
    /** The same compiler's last decoded module per identity, updated in place. */
    readonly decoded?: Map<string, Transform.compile.ReturnType> | undefined
    /** The result of the same compiler's previous call. */
    readonly previous?: Graph.compile.ReturnType | undefined
  }
}

/** Graph option for hosts that read module code, stylesheets, and configuration catalogs only. */
export const lean = Symbol('lean graph output')

/** Graph option for hosts that read no web module maps, which the engine then leaves empty. */
export const unmapped = Symbol('unmapped graph output')

/**
 * Encodes native options as the engine reads them. Sets are written in the `Css.compile` wire
 * format, so the engine decodes them as it decodes literal definitions.
 * @param options - Native options of `Native.compile` or a native graph.
 * @returns The engine's native input.
 */
export function native(
  options: Omit<Native.compile.Options, 'moduleId' | 'source'>,
) {
  return {
    colorScheme: options.colorScheme,
    contextual: options.contextual,
    fonts: options.fonts,
    platform: options.platform,
    runtime: options[Edits.runtime],
    set: options.set,
    units: options.units,
    vars:
      options.vars === undefined
        ? undefined
        : Wire.encode({
            styles: { styles: [] },
            vars: options.vars,
          } as unknown as Css.compile.Options),
  }
}

// A graph's native module carries the web output shape with empty CSS.
function nativeModule(value: NativeModule): Transform.compile.ReturnType {
  return Object.freeze({
    [ClassName.rules]: Object.freeze({}),
    classes: Object.freeze({}),
    [Edits.key]: value.edits,
    code: value.code,
    css: '',
    cssMap: {
      version: 3 as const,
      names: [],
      sources: [],
      mappings: '',
    },
    map: value.map,
    vars: Object.freeze({}),
  }) as Transform.compile.ReturnType
}

function rendered(value: Rendered) {
  return Object.freeze({
    ...(value.id === undefined ? {} : { id: value.id }),
    css: value.css,
    map: value.map,
    assets: Object.freeze(Object.assign(Object.create(null), value.assets)),
    owners: Object.freeze(Object.assign(Object.create(null), value.owners)),
  })
}
