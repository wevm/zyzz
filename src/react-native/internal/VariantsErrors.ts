/**
 * Defines the native recipe compiler's error apart from its code, so compiler hosts report it
 * without loading it.
 * @module
 */

/** Invalid or unbounded static recipe data. */
export class CompileError extends Error {
  /** Stable namespaced diagnostic name. */
  override name = 'Variants.CompileError'
}
