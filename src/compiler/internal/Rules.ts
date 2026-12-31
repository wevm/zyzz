/**
 * Joins the stylesheets of a graph's modules into one.
 * @module
 */

/**
 * Orders the rules of a graph compiled with sorted shared rules. Theme and color scheme scopes
 * come first, since styles may assign the variables they declare. Contextual rules keep their
 * order after the shared rules they may override.
 *
 * Shared rules sort by property, where a shorthand precedes its longhands, and then by value,
 * with rules that hold only conditions last. The compiler splits the declarations of one element
 * between shared rules only where that order keeps the authored result. Sorting also compresses
 * better, and any module order gives the same rules.
 * @param rules - The modules' rules, one per line of their stylesheets, dependencies first.
 * @returns The stylesheet, with each generated rule once.
 */
export function sheet(rules: readonly string[]): string {
  const conditional: string[] = []
  const contextual: string[] = []
  const output: string[] = []
  const shared: string[] = []

  for (const rule of new Set(rules)) {
    // The compiler names shared rules with conditions apart. Modules with namespaces share none,
    // and a default namespace prefixes their selectors.
    if (/^(?:@[^{]*\{)*\.zzy/.test(rule)) conditional.push(rule)
    // Other shared rules move their selector last, so strings compare by property and then value.
    // CSS text holds no null character, which sorts a property before the names it starts.
    else if (/^\.z[a-z]/.test(rule)) {
      const start = rule.indexOf('{')
      const colon = rule.indexOf(':', start)

      shared.push(
        `${rule.slice(start, colon)}\0${rule.slice(colon + 1)}${rule.slice(0, start)}`,
      )
    } else if (
      /^(?:@[^{]*\{)*(?:[\w-]+\|\*)?\.z_[\w-]{6}[0-9a-z]+\{/.test(rule)
    )
      contextual.push(rule)
    else if (rule) output.push(rule)
  }

  for (const rule of shared.sort()) {
    const colon = rule.indexOf('\0')
    const end = rule.lastIndexOf('}') + 1

    output.push(
      `${rule.slice(end)}${rule.slice(0, colon)}:${rule.slice(colon + 1, end)}`,
    )
  }

  return [...output, ...conditional.sort(), ...contextual].join('\n')
}
