/**
 * Rebuilds frozen module output from the engine's encoding, independently of the engine that
 * produced it, so hosts without the native addon decode the same shape.
 * @module
 */
import type * as Mapping from '@jridgewell/gen-mapping'
import * as ClassName from '../../web/internal/ClassName.js'
import * as ThemeRules from '../../web/internal/Themes.js'
import type * as Transform from '../Transform.js'

/** One module's transform output as the engine encodes it. */
export type Encoded = Records & {
  readonly code: string
  readonly css: string
  readonly cssMap: Mapping.EncodedSourceMap
  readonly map: Transform.compile.ReturnType['map']
  readonly shared?: readonly ThemeRules.Resource[] | undefined
  readonly vars: Readonly<Record<string, string>>
}

/** A module's class, rule, and unit records as the engine encodes them. */
export type Records = {
  readonly classes: Readonly<Record<string, string>>
  readonly rules: Readonly<Record<string, string>>
  readonly units: readonly (readonly [string, boolean, string])[]
}

/** Module fields that cross the engine boundary as raw text beside the JSON. */
export type Texts = {
  readonly code: string
  readonly css: string
  readonly cssMap: string
  readonly map: string
}

/**
 * Rebuilds one module's frozen transform output. Records and separate maps decode when first
 * read, so a module whose classes, rules, units, or maps are never read skips their parsing.
 * @param value - The encoded module, without the fields that `options` supplies.
 * @param options - Module text and the fields the engine wrote apart.
 * @returns The output `Transform.compile` returns.
 */
export function decode(
  value: Partial<Encoded> & Pick<Encoded, 'vars'>,
  options: decode.Options = {},
): Transform.compile.ReturnType {
  const { records, source, texts } = options

  // The engine writes `0` for content the caller supplied separately, so it crosses once.
  function restore(map: Mapping.EncodedSourceMap): Mapping.EncodedSourceMap {
    const contents = map.sourcesContent as (string | null | 0)[] | undefined

    if (source !== undefined)
      for (let index = 0; index < (contents?.length ?? 0); index++)
        if (contents![index] === 0) contents![index] = source

    return map
  }

  let decoded: Records | undefined =
    records === undefined ? (value as Records) : undefined
  let classes: Transform.compile.ReturnType['classes'] | undefined
  let cssMap: Mapping.EncodedSourceMap | undefined
  let map: Mapping.EncodedSourceMap | undefined
  let rules: Transform.compile.ReturnType[typeof ClassName.rules] | undefined
  let units: Transform.compile.ReturnType[typeof ClassName.units] | undefined
  const read = () => (decoded ??= JSON.parse(records!) as Records)

  const result = {
    // Parsed records are fresh, so they freeze in place rather than as copies.
    get classes() {
      return (classes ??= Object.freeze(read().classes))
    },
    code: texts?.code ?? value.code!,
    css: texts?.css ?? value.css!,
    get cssMap() {
      return (cssMap ??= restore(
        texts ? JSON.parse(texts.cssMap) : value.cssMap!,
      ))
    },
    get map() {
      return (map ??= restore(texts ? JSON.parse(texts.map) : value.map!))
    },
    vars: Object.freeze(Object.assign(Object.create(null), value.vars)),
  }

  if (value.shared)
    Object.assign(result, {
      [ThemeRules.shared]: Object.freeze(
        value.shared.map((resource) => Object.freeze(resource)),
      ),
    })

  // Lean output holds no records, and defining each accessor takes a few microseconds.
  if (!decoded || decoded.rules)
    Object.defineProperties(result, {
      [ClassName.rules]: {
        enumerable: false,
        get: () => (rules ??= Object.freeze(read().rules)),
      },
      [ClassName.units]: {
        enumerable: false,
        get: () =>
          (units ??= new Map(
            read().units.map(([key, borrowed, name]) => [
              key,
              { borrowed, name },
            ]),
          )),
      },
    })

  return Object.freeze(result) as Transform.compile.ReturnType
}

/** Decoding inputs beside the encoded module. */
export declare namespace decode {
  /** Fields the engine wrote outside the module's JSON. */
  type Options = {
    /** JSON text of the module's records. */
    readonly records?: string | undefined
    /** Module text the engine left out of the maps' `sourcesContent`. */
    readonly source?: string | undefined
    /** Code, stylesheet, and map texts. */
    readonly texts?: Texts | undefined
  }
}
