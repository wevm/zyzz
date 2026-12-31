/**
 * Defines the symbols that carry compiler options and results between modules. The package's
 * bundled compiler and its other modules import this one, so both use the same symbols.
 * @module
 */

/**
 * Marks a graph whose modules' stylesheets load together. Shared rules then take names from
 * their content, so modules share equal rules and every graph of a build names them alike.
 * `sorted` promises one stylesheet that `Rules.sheet` joins, whose order lets declarations of
 * related properties take a rule each. Module stylesheets then have empty maps.
 */
export const complete = Symbol('zyzz.css.complete')

/** Carries authored names between source extraction and CSS emission. */
export const labels = Symbol('zyzz.css.labels')

/**
 * Marks an application graph holding every module that may interpolate a style definition into
 * a selector, whose contracts no consumer reads. Production class lists then omit identity
 * classes that no selector references.
 */
export const references = Symbol('zyzz.css.references')

/** Carries exact emitted rule bodies for graph-wide collision checks. */
export const rules = Symbol('zyzz.css.rules')

/** Selects independently shareable defaults or all token rules. */
export const shared = Symbol('shared token rules')

/** Exposes a scope's shared name table to compilers outside this JavaScript realm. */
export const state = Symbol('zyzz.css.units.state')

/** Carries a compilation's unit naming scope in, and its naming decisions out. */
export const units = Symbol('zyzz.css.units')
