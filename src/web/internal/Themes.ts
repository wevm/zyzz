/**
 * Names theme scopes and describes the token resources delivered with them.
 * @module
 */
import * as Identity from '../../internal/Identity.js'

export { shared } from './Keys.js'

/** One generated definition whose scope order must remain intact. */
export type Resource = {
  /** Complete fallback or scoped token definition. */
  readonly css: string
  /** Stable identity for stylesheet replacement during development. */
  readonly id: string
  /** Generated declarations eligible for consolidation. */
  readonly rules?: readonly Rule[] | undefined
}

/** One generated custom-property declaration and its ordered conditional scope. */
export type Rule = {
  /** Outer-to-inner conditional rules. */
  readonly conditions: readonly string[]
  /** Generated custom-property name. */
  readonly property: string
  /** Theme or universal fallback selector. */
  readonly selector: string
  /** Serialized custom-property value. */
  readonly value: string
}

/** Names an authored scope without its private source identity. */
export function scope(value: string, identity?: string): string {
  const namespace = identity?.startsWith('id-') ? `${identity.slice(3)}-` : ''
  return `z-theme-${namespace}${Identity.name(value)}`
}
