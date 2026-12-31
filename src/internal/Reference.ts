/**
 * Marks and recognizes token references without the grammars their values follow, so compiler
 * hosts encode them without loading authoring code.
 * @module
 */
import type * as Token from './Token.js'

/** Retains full scopes when styles may have been compiled in another graph. */
export const complete = Symbol('zyzz.contract.complete')

/** Constructs a frozen reference without registering global state. */
export function create(
  options: Omit<Token.Reference, typeof reference>,
): Token.Reference {
  return Object.freeze({ ...options, [reference]: true as const })
}

/** Internal definition metadata; never enumerable consumer output. */
export const definition = Symbol('zyzz.theme')

/** Identifies structured web expressions independently of literal CSS text. */
export const expression = Symbol('zyzz.expression')

/** Stable package/module/binding identity supplied by source adapters. */
export const identity = Symbol('zyzz.contract.identity')

/** Recognizes references without invoking getters on untrusted style values. */
export function is(value: unknown): value is Token.Reference {
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getOwnPropertyDescriptor(value, reference)?.value !== true
  )
    return false

  if (!Object.isFrozen(value)) return false

  const fields = Object.getOwnPropertyDescriptors(value)

  return ['contract', 'group', 'path', 'value'].every(
    (key) => fields[key] && 'value' in fields[key]!,
  )
}

/** Recognizes compiler-owned expression data without invoking getters. */
export function isExpression(value: unknown): value is Token.Expression {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getOwnPropertyDescriptor(value, expression)?.value === true
  )
}

/** Marks a portable token reference. */
export const reference = Symbol('zyzz.token')

/** Marks web-only references distinctly from portable tokens. */
export const web = Symbol('zyzz.web.variable')
