/** Ordered stylesheet contribution data and layer ordering. @module */
import type * as Block from './Block.js'
import type * as Namespace from './Namespace.js'
import type * as Style from '../../Style.js'

/** Explicit stylesheet data supplied by source adapters or in-memory callers. */
export type Definition = {
  /** Enclosing groups in authored outermost-first order. */
  readonly within?: readonly string[] | undefined
} & (
  | {
      /** Whether the registered value inherits from its parent element. */
      readonly inherits: boolean
      /** Computationally independent initial CSS value. */
      readonly initialValue?: number | string | undefined
      /** Emits a CSS custom-property registration rule. */
      readonly kind: 'property'
      /** Registered custom-property name, including the -- prefix. */
      readonly name: `--${string}`
      /** CSS Properties and Values syntax descriptor. */
      readonly syntax: string
    }
  | {
      readonly kind: 'rule'
      readonly selector: string
      readonly style: Style.NamedStyle
    }
  | {
      readonly kind: 'font-face'
      readonly declarations: Readonly<Record<string, string | number>>
    }
  | {
      readonly kind: 'keyframes'
      readonly name: string
      readonly frames: readonly {
        readonly stop: string
        readonly style: Style.NamedStyle
      }[]
    }
  | {
      /** Structured named descriptor rule. */
      readonly kind: 'descriptor'
      /** Compiler-owned rule name. */
      readonly name: string
      /** CSS descriptor rule family. */
      readonly rule: 'color-profile' | 'counter-style' | 'font-palette-values'
      /** Authored scalar descriptors. */
      readonly declarations: Readonly<Record<string, string | number>>
    }
  | {
      /** Structured document-level descriptor rule. */
      readonly kind: 'block'
      /** CSS rule header. */
      readonly header: string
      /** Descriptors and nested blocks in authored order. */
      readonly entries: readonly Block.Entry[]
    }
  | (Namespace.Definition & { readonly kind: 'namespace' })
  | {
      readonly kind: 'import'
      readonly url: string
      readonly layer?: string | true | undefined
      readonly supports?: string | undefined
      readonly media?: string | undefined
    }
  | {
      readonly kind: 'custom-media'
      readonly name: string
      readonly query: string | boolean
    }
  | { readonly kind: 'layers'; readonly names: readonly string[] }
)
