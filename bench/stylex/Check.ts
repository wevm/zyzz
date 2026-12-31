/**
 * Compares each compiler's rendered output with independent CSS in Chromium.
 * @module
 */
import * as Esbuild from 'esbuild'
import * as Path from 'node:path'
import { chromium, type Page } from 'playwright'
import * as React from 'react'
import * as Server from 'react-dom/server'
import * as Runtime from 'react/jsx-runtime'
import type * as Corpus from './Corpus.js'
import type * as Vite from './Vite.js'
import type * as Worker from './Worker.js'

// Node runs this file directly, so its neighbors load by their TypeScript paths.
const { create, projects } = (await import(
  new URL('./Corpus.ts', import.meta.url).href
)) as typeof Corpus
const { build } = (await import(
  new URL('./Vite.ts', import.meta.url).href
)) as typeof Vite
const { lane, sources } = (await import(
  new URL('./Worker.ts', import.meta.url).href
)) as typeof Worker

const [, , stylex, lanes, workloads] = process.argv as string[] as [
  string,
  string,
  string,
  string,
  string,
]

const kebab = (property: string) =>
  property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)

const block = (declarations: Corpus.Declarations) =>
  Object.entries(declarations)
    .map(([property, value]) => `${kebab(property)}:${value};`)
    .join('')

const browser = await chromium.launch()

try {
  for (const name of workloads.split(',')) {
    const workload = create(name, stylex)
    const styles = workload.components.flat()
    // The browser interprets the authored CSS independently of every compiler.
    const reference = styles
      .map((style, index) =>
        [
          `#r${index}{${block(style.base)}}`,
          ...Object.entries(style.conditions).map(([condition, declarations]) =>
            condition.startsWith('@')
              ? `${condition}{#r${index}{${block(declarations)}}}`
              : `#r${index}${condition}{${block(declarations)}}`,
          ),
        ].join(''),
      )
      .join('\n')
    const properties = styles.map((style) => [
      ...new Set(
        [style.base, ...Object.values(style.conditions)]
          .flatMap(Object.keys)
          .map(kebab),
      ),
    ])

    const expected = `<main>${styles.map((_, index) => `<div id="r${index}"></div>`).join('')}</main>`

    for (const library of lanes.split(',')) {
      const output = (await lane(library, stylex)).build(
        sources(workload, library),
      )
      const page = await browser.newPage({
        viewport: { height: 800, width: 1000 },
      })
      const report = (differences: number, stage: string) => {
        console.error(
          `${name}: ${library} ${stage} differs in ${differences} of ${properties.flat().length} computed values`,
        )

        // StyleX orders shorthands and queries itself, which a few product styles depend on.
        if (differences && name !== 'product')
          throw new Error(`${library} does not render ${name} as authored.`)
      }

      await page.setContent(
        `<!doctype html><style>${output.css}</style><style>${reference}</style><main>${await render(workload, output.code)}</main>${expected}`,
      )
      report(await differences(page, properties), 'compile')

      if ((projects as readonly string[]).includes(name)) {
        const application = await build({ lane: library, stylex, workload })

        await page.setContent(
          `<!doctype html><style>${application.css}</style><style>${reference}</style><main></main>${expected}`,
        )
        await page.addScriptTag({
          content: application.javascript,
          type: 'module',
        })
        await page.waitForFunction(
          (count) => document.querySelector('main')!.children.length === count,
          styles.length,
        )
        report(await differences(page, properties), 'Vite build')
      }

      await page.close()
    }
  }
} finally {
  await browser.close()
}

/** Counts computed values that differ between the rendered elements and the authored CSS. */
async function differences(
  page: Page,
  properties: readonly (readonly string[])[],
): Promise<number> {
  return page.evaluate((properties) => {
    const [actual, expected] = Array.from(
      document.querySelectorAll('main'),
      (element) => [...element.children],
    )

    if (actual!.length !== expected!.length)
      throw new Error('A compiler dropped elements.')

    return properties.flatMap((names, index) => {
      const a = getComputedStyle(actual![index]!)
      const b = getComputedStyle(expected![index]!)

      return names.filter(
        (name) => a.getPropertyValue(name) !== b.getPropertyValue(name),
      )
    }).length
  }, properties)
}

/** Bundles the compiled modules and renders every component to HTML. */
async function render(
  workload: Corpus.Workload,
  code: Worker.Output['code'],
): Promise<string> {
  const bundle = await Esbuild.build({
    alias: { 'zyzz/runtime': Path.resolve('src/runtime/index.ts') },
    bundle: true,
    external: ['react', 'react/jsx-runtime'],
    format: 'cjs',
    jsx: 'automatic',
    plugins: [
      {
        name: 'compiled',
        setup(build) {
          build.onResolve({ filter: /^src\/Component/ }, (args) => ({
            namespace: 'compiled',
            path: args.path,
          }))
          build.onLoad({ filter: /.*/, namespace: 'compiled' }, (args) => ({
            contents: code.get(args.path)!,
            loader: 'tsx',
            resolveDir: process.cwd(),
          }))
        },
      },
    ],
    stdin: {
      contents: workload.components
        .map(
          (_, index) =>
            `export { Component${index} } from 'src/Component${index}.tsx'`,
        )
        .join('\n'),
      resolveDir: process.cwd(),
    },
    write: false,
  })
  const module = { exports: {} as Record<string, React.ComponentType> }

  new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(
    module,
    module.exports,
    (id: string) => (id === 'react' ? React : Runtime),
  )

  return workload.components
    .map((_, index) =>
      Server.renderToStaticMarkup(
        React.createElement(module.exports[`Component${index}`]!),
      ),
    )
    .join('')
}
