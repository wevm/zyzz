/** Carries CSS namespace statements through a host's bundler to the stylesheet prolog. @module */
import MagicString, { Bundle } from 'magic-string'
import * as Mapping from '@jridgewell/gen-mapping'
import * as Trace from '@jridgewell/trace-mapping'
import * as AtRules from './AtRules.js'

/** Shields namespaces until Vite has concatenated and minified its CSS chunks. */
export function protect(css: string): string {
  return AtRules.rename(css, 'namespace', '-zyzz-ns-')
}

/** Restores namespace declarations to the stylesheet prolog after bundling. */
export function bundle(css: string, previous?: Mapping.EncodedSourceMap) {
  if (!css.includes('@-zyzz-ns-')) return { css, map: previous }
  const lines = [0]
  for (let index = 0; index < css.length; index++)
    if (css[index] === '\n') lines.push(index + 1)
  const statements: { start: number; end: number; namespace: boolean }[] = []
  AtRules.transform({
    filename: 'bundle.css',
    code: new TextEncoder().encode(css),
    visitor: {
      StyleSheet(sheet) {
        let prolog = true
        for (const rule of sheet.rules) {
          const namespace =
            rule.type === 'unknown' && rule.value.name === '-zyzz-ns-'
          if (
            !namespace &&
            rule.type !== 'import' &&
            rule.type !== 'layer-statement'
          )
            prolog = false
          if (
            !namespace &&
            rule.type !== 'import' &&
            !(rule.type === 'layer-statement' && prolog)
          )
            continue
          if (!('value' in rule) || !('loc' in rule.value)) continue
          const start = lines[rule.value.loc.line]! + rule.value.loc.column - 1
          let quote = '',
            parentheses = 0,
            end = start
          for (; end < css.length; end++) {
            const char = css[end]
            if (char === '\\') {
              end++
              continue
            }
            if (quote) {
              if (char === quote) quote = ''
              continue
            }
            if (char === '"' || char === "'") quote = char
            else if (char === '/' && css[end + 1] === '*')
              end = css.indexOf('*/', end + 2) + 1
            else if (char === '(') parentheses++
            else if (char === ')') parentheses--
            else if (char === ';' && !parentheses) {
              end++
              break
            }
          }
          statements.push({ start, end, namespace })
        }
      },
    },
  })
  const original = new MagicString(css, { filename: 'bundle.css' })
  const output = new Bundle({ separator: '' })
  const remaining = original.clone()
  const seen = new Set<string>()
  for (const statement of statements.toSorted(
    (a, b) => Number(a.namespace) - Number(b.namespace),
  )) {
    const text = css.slice(statement.start, statement.end)
    remaining.remove(statement.start, statement.end)
    if (statement.namespace && seen.has(text)) continue
    if (statement.namespace) seen.add(text)
    output.addSource({
      content: original.snip(statement.start, statement.end),
      filename: 'bundle.css',
    })
  }
  output.addSource({ content: remaining, filename: 'bundle.css' })
  const restored = AtRules.rename(output.toString(), '-zyzz-ns-', 'namespace')
  if (!previous) return { css: restored, map: previous }
  const input = new Trace.TraceMap(previous)
  const map = new Mapping.GenMapping({ file: previous.file ?? 'bundle.css' })
  Trace.eachMapping(
    new Trace.TraceMap(
      output.generateMap({ hires: true, includeContent: true }).toString(),
    ),
    (entry) => {
      if (entry.originalLine === null || entry.originalColumn === null) return
      const original = Trace.originalPositionFor(input, {
        line: entry.originalLine,
        column: entry.originalColumn,
      })
      if (
        original.source === null ||
        original.line === null ||
        original.column === null
      )
        return
      const generated = {
        line: entry.generatedLine,
        column: entry.generatedColumn,
      }
      const position = { line: original.line, column: original.column }
      if (original.name)
        Mapping.addMapping(map, {
          generated,
          original: position,
          source: original.source,
          name: original.name,
        })
      else
        Mapping.addMapping(map, {
          generated,
          original: position,
          source: original.source,
        })
    },
  )
  previous.sources.forEach((source, index) => {
    if (source !== null)
      Mapping.setSourceContent(
        map,
        source,
        previous.sourcesContent?.[index] ?? null,
      )
  })
  return { css: restored, map: Mapping.toEncodedMap(map) }
}
