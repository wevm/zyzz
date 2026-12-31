/**
 * Authors the same component modules for Zyzz and StyleX.
 * @module
 */
import * as Fs from 'node:fs'
import * as Module from 'node:module'
import * as Path from 'node:path'
import type * as Shared from '../Corpus.js'

// Node runs this file directly, so the shared corpus loads by its TypeScript path.
const { cases, styles } = (await import(
  new URL('../Corpus.ts', import.meta.url).href
)) as typeof Shared

/** Literal declarations of one style or condition. */
export type Declarations = Readonly<Record<string, number | string>>

/** One component module, as the styles its elements apply in order. */
export type Component = readonly Style[]

/** One style, with the declarations each condition changes. */
export type Style = {
  /** Unconditional declarations. */
  readonly base: Declarations
  /** Declarations keyed by pseudo-class or media query, in authored order. */
  readonly conditions: Readonly<Record<string, Declarations>>
}

/** One measured project. */
export type Workload = {
  /** Component modules. */
  readonly components: readonly Component[]
  /** Report identifier. */
  readonly name: string
}

/**
 * Writes a component that applies every style to its own element. The `vite` library leaves the
 * elements unstyled.
 */
export function author(
  library: 'stylex' | 'vite' | 'zyzz',
  component: Component,
  name: string,
): string {
  const elements = component
    .map((_, index) => {
      if (library === 'vite') return '      <div />'
      if (library === 'zyzz') return `      <div {...styles.item${index}()} />`

      return `      <div {...stylex.props(styles.item${index})} />`
    })
    .join('\n')
  const body = `export function ${name}() {\n  return (\n    <>\n${elements}\n    </>\n  )\n}\n`

  if (library === 'vite') return body
  if (library === 'zyzz')
    return `import { style } from 'zyzz'\n\n${body}\nnamespace styles {\n${component
      .map(
        (style, index) =>
          `  export const item${index} = style(${print({ ...style.base, ...style.conditions }, 2)})`,
      )
      .join('\n\n')}\n}\n`

  return `import * as stylex from '@stylexjs/stylex'\n\n${body}\nconst styles = stylex.create(${print(
    Object.fromEntries(
      component.map((style, index) => [`item${index}`, conditional(style)]),
    ),
    0,
  )})\n`
}

/** Nests each condition inside its properties, as StyleX authors them. */
function conditional(style: Style): Readonly<Record<string, unknown>> {
  const output: Record<string, unknown> = { ...style.base }

  for (const [condition, declarations] of Object.entries(style.conditions))
    for (const [property, value] of Object.entries(declarations)) {
      const current = output[property]

      output[property] =
        typeof current === 'object'
          ? { ...current, [condition]: value }
          : { default: current ?? null, [condition]: value }
    }

  return output
}

function print(value: unknown, indent: number): string {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value)

  const pad = ' '.repeat(indent)

  return `{\n${Object.entries(value)
    .map(
      ([key, entry]) =>
        `${pad}  ${/^[a-z]\w*$/i.test(key) ? key : JSON.stringify(key)}: ${print(entry, indent + 2)},`,
    )
    .join('\n')}\n${pad}}`
}

/** Workloads of many modules, which also build as Vite applications. */
export const projects = ['project-100', 'project-1000', 'product'] as const

/** Workload names, from single modules to complete projects. */
export const names = [
  ...cases.map((workload) => workload.name),
  ...projects,
] as const

/**
 * Creates one workload. Single modules and generated projects use the shared corpus, and `product`
 * uses the styles StyleX publishes in its own size benchmark.
 */
export function create(name: string, stylex: string): Workload {
  const plain = (base: unknown): Style => ({
    base: base as Declarations,
    conditions: {},
  })

  if (name === 'product') return { components: product(stylex), name }

  const shared = cases.find((workload) => workload.name === name)
  if (shared) return { components: [styles(shared).map(plain)], name }

  // Three styles per module, as in a small component.
  const count = Number(name.replace('project-', ''))
  const app = styles({ count: count * 3, name, pattern: 'app' }).map(plain)

  return {
    components: Array.from({ length: count }, (_, index) =>
      app.slice(index * 3, index * 3 + 3),
    ),
    name,
  }
}

const legacy: Readonly<Record<string, string>> = {
  borderEndColor: 'borderInlineEndColor',
  borderEndStyle: 'borderInlineEndStyle',
  borderEndWidth: 'borderInlineEndWidth',
  borderStartColor: 'borderInlineStartColor',
  borderStartStyle: 'borderInlineStartStyle',
  borderStartWidth: 'borderInlineStartWidth',
  end: 'insetInlineEnd',
  marginEnd: 'marginInlineEnd',
  marginHorizontal: 'marginInline',
  marginStart: 'marginInlineStart',
  marginVertical: 'marginBlock',
  paddingEnd: 'paddingInlineEnd',
  paddingHorizontal: 'paddingInline',
  paddingStart: 'paddingInlineStart',
  paddingVertical: 'paddingBlock',
  start: 'insetInlineStart',
}

const unitless = new Set([
  'animationIterationCount',
  'columnCount',
  'fillOpacity',
  'flex',
  'flexGrow',
  'flexShrink',
  'fontWeight',
  'lineHeight',
  'opacity',
  'order',
  'strokeOpacity',
  'WebkitLineClamp',
  'zIndex',
  'zoom',
])

/**
 * Reads the product styles behind StyleX's size benchmark, one component per `stylex.create`.
 * Legacy property names and numeric lengths become the CSS that both libraries accept.
 * Every eleventh component is kept, which spreads 2,000 modules over the whole fixture.
 */
function product(stylex: string): readonly Component[] {
  const file = Path.join(
    stylex,
    'packages/benchmarks/size/fixtures/lotsOfStyles.js',
  )
  const source = Fs.readFileSync(file, 'utf8')
    // Animation names stay plain strings, so modules hold only literal styles.
    .replace(
      /^import .*$/m,
      "const stylex = { create: (value) => value, keyframes: () => 'pulse' };",
    )
    .replace('export const lotsOfStyles =', 'module.exports =')
  const module = { exports: [] as readonly (Record<string, object> | string)[] }

  // The fixture is one array of literal `stylex.create` calls.
  new Function('module', 'require', source)(
    module,
    Module.createRequire(import.meta.url),
  )

  const declaration = (
    property: string,
    value: number | string,
  ): readonly [string, number | string] => [
    legacy[property] ?? property,
    (() => {
      if (typeof value === 'string')
        return value
          .replace(/\s+/g, ' ')
          .replace(/\s*!important$/, ' !important')

      return unitless.has(property) ? value : `${value}px`
    })(),
  ]

  const groups = module.exports.filter(
    // Animation names sit between the style groups.
    (group, index): group is Record<string, object> =>
      index % 11 === 0 && typeof group === 'object',
  )

  return groups.map((group) =>
    Object.values(group).map((style) => {
      const base: (readonly [string, number | string])[] = []
      const conditions: Record<string, Declarations> = {}

      for (const [key, value] of Object.entries(style)) {
        if (typeof value === 'object' && value !== null)
          conditions[key] = Object.fromEntries(
            Object.entries(value).map(([property, entry]) =>
              declaration(property, entry as number | string),
            ),
          )
        else base.push(declaration(key, value))
      }

      return { base: Object.fromEntries(base), conditions }
    }),
  )
}
