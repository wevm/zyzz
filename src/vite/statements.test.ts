/** Verifies production delivery of stylesheet imports and namespaced module selectors. @module */
import * as Trace from '@jridgewell/trace-mapping'
import * as Lightning from 'lightningcss'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { chromium } from 'playwright'
import * as Vite from 'vite'
import { describe, expect, test } from 'vite-plus/test'
import { zyzz } from 'zyzz/vite'

describe('zyzz', () => {
  test.each([false, 'esbuild', 'lightningcss'] as const)(
    'preserves font palette family lists through %s CSS minification',
    async (cssMinify) => {
      const root = await Fs.mkdtemp(Path.resolve('.fixture-palette-list-'))
      try {
        await Fs.writeFile(
          Path.join(root, 'index.html'),
          '<script type="module" src="/main.ts"></script>',
        )
        await Fs.writeFile(
          Path.join(root, 'main.ts'),
          `import {fontPaletteValues,global} from 'zyzz/web';const palette=fontPaletteValues({fontFamily:'Evidence, "Second Family"',basePalette:1});global({body:{fontPalette:palette}});`,
        )
        const build = await Vite.build({
          root,
          configFile: false,
          logLevel: 'silent',
          plugins: [zyzz()],
          build: { write: false, minify: false, cssMinify },
        })
        if (!('output' in build)) throw new Error('Expected one Rollup output')
        const css = build.output
          .filter(
            (value) =>
              value.type === 'asset' && value.fileName.endsWith('.css'),
          )
          .map((value) => (value.type === 'asset' ? String(value.source) : ''))
          .join('\n')
        expect(css.includes('@font-palette-values')).toMatchInlineSnapshot(
          'true',
        )
        expect(
          /font-family:\s*Evidence,\s*"Second Family"/.test(css),
        ).toMatchInlineSnapshot('true')
        expect(css.includes('@-zyzz-')).toMatchInlineSnapshot('false')
      } finally {
        await Fs.rm(root, { recursive: true, force: true })
      }
    },
  )
  test.each(['external', 'inline'] as const)(
    'composes %s maps after namespace hoisting',
    async (mode) => {
      const root = await Fs.mkdtemp(Path.resolve('.fixture-namespace-map-'))
      try {
        await Fs.writeFile(
          Path.join(root, 'index.html'),
          '<script type="module" src="/main.ts"></script>',
        )
        await Fs.writeFile(
          Path.join(root, 'main.ts'),
          `import {namespace,global} from 'zyzz/web';namespace({uri:'http://www.w3.org/2000/svg'});global({rect:{fill:'red'}});`,
        )
        const build = await Vite.build({
          root,
          configFile: false,
          logLevel: 'silent',
          plugins: [
            zyzz(),
            {
              name: 'css-map-producer',
              generateBundle: {
                order: 'pre',
                handler(_, bundle) {
                  for (const asset of Object.values(bundle)) {
                    if (
                      asset.type !== 'asset' ||
                      !asset.fileName.endsWith('.css')
                    )
                      continue
                    // A real CSS processor supplies the map consumed by the final prolog pass.
                    const result = Lightning.transform({
                      filename: 'before.css',
                      code: Buffer.from(
                        '@layer a { .first { color: red } } @layer b,a;' +
                          String(asset.source),
                      ),
                      sourceMap: true,
                      minify: true,
                    })
                    asset.source =
                      result.code.toString() +
                      '@layer x{.late{color:blue}}@layer y,x;'
                    if (mode === 'external') {
                      this.emitFile({
                        type: 'asset',
                        fileName: asset.fileName + '.map',
                        source: result.map!,
                      })
                      asset.source +=
                        '\n/*# sourceMappingURL=' +
                        Path.basename(asset.fileName) +
                        '.map */'
                    } else
                      asset.source +=
                        '\n/*# sourceMappingURL=data:application/json;base64,' +
                        Buffer.from(result.map!).toString('base64') +
                        ' */'
                  }
                },
              },
            },
          ],
          build: { write: false, cssMinify: false },
        })
        if (!('output' in build)) throw new Error('Expected one build')
        const asset = build.output.find(
          (asset) => asset.type === 'asset' && asset.fileName.endsWith('.css'),
        )!
        if (asset.type !== 'asset') throw new Error('Expected CSS')
        const css = String(asset.source)
        const external = build.output.find(
          (asset) =>
            asset.type === 'asset' && asset.fileName.endsWith('.css.map'),
        )
        const map =
          mode === 'external' && external?.type === 'asset'
            ? JSON.parse(String(external.source))
            : JSON.parse(
                Buffer.from(
                  css.match(/base64,([A-Za-z0-9+/=]+)/)![1]!,
                  'base64',
                ).toString(),
              )
        const offset = css.indexOf('|rect')
        const prefix = css.slice(0, offset)
        const original = Trace.originalPositionFor(new Trace.TraceMap(map), {
          line: prefix.split('\n').length,
          column: prefix.split('\n').at(-1)!.length,
        })
        expect(original.source).toMatchInlineSnapshot('"before.css"')
        const content = Trace.sourceContentFor(
          new Trace.TraceMap(map),
          original.source!,
        )!
        expect(
          content
            .split('\n')
            [original.line! - 1]!.slice(original.column!)
            .startsWith('z-n'),
        ).toMatchInlineSnapshot('true')
        expect(css.startsWith('@namespace ')).toMatchInlineSnapshot('true')
        expect(
          css.indexOf('@layer x{') < css.indexOf('@layer y,x;'),
        ).toMatchInlineSnapshot('true')
      } finally {
        await Fs.rm(root, { recursive: true, force: true })
      }
    },
  )
  test.each([false, 'lightningcss', 'esbuild'] as const)(
    'bundles %s imported CSS assets and namespace declarations in legal order',
    async (cssMinify) => {
      const root = await Fs.mkdtemp(Path.resolve('.fixture-statements-vite-'))
      try {
        await Fs.writeFile(
          Path.join(root, 'index.html'),
          '<svg xmlns="http://www.w3.org/2000/svg"><rect id="icon"/></svg><script type="module" src="/main.ts"></script>',
        )
        await Fs.writeFile(
          Path.join(root, 'main.ts'),
          `import {style} from 'zyzz';import {namespace,importCss,global} from 'zyzz/web';namespace({uri:'http://www.w3.org/2000/svg'});importCss({url:'./base.css'});global({rect:{stroke:'blue'}});const props=style({fill:'red'})();document.querySelector('#icon').setAttribute('class',props.className);`,
        )
        await Fs.writeFile(
          Path.join(root, 'base.css'),
          'body{background-image:url(./pixel.svg)}',
        )
        await Fs.writeFile(
          Path.join(root, 'pixel.svg'),
          '<svg xmlns="http://www.w3.org/2000/svg"/>',
        )
        const build = await Vite.build({
          root,
          configFile: false,
          logLevel: 'silent',
          plugins: [zyzz()],
          build: { write: false, minify: false, cssMinify },
        })
        if (!('output' in build)) throw new Error('Expected one Rollup output')
        const css = build.output
          .filter(
            (value) =>
              value.type === 'asset' && value.fileName.endsWith('.css'),
          )
          .map((value) => (value.type === 'asset' ? String(value.source) : ''))
          .join('\n')
        const parsed = Lightning.transform({
          filename: 'built.css',
          code: Buffer.from(css),
        })
        expect({
          namespaceCount: (css.match(/@namespace /g) ?? []).length,
          importedAsset: css.includes('data:image/svg+xml'),
          shield: css.includes('@-zyzz-'),
          rules: parsed.code.toString().includes('|rect'),
        }).toMatchInlineSnapshot(`
          {
            "importedAsset": true,
            "namespaceCount": 1,
            "rules": true,
            "shield": false,
          }
        `)
      } finally {
        await Fs.rm(root, { recursive: true, force: true })
      }
    },
  )

  test('joins the rules of modules that bind namespaces', async () => {
    const root = await Fs.mkdtemp(Path.resolve('.fixture-namespaces-vite-'))
    const browser = await chromium.launch()

    try {
      for (const [file, source] of Object.entries({
        // One prefix names another namespace in each module, so equal selectors differ.
        'annotation.ts': `import { style } from 'zyzz'
import { namespace } from 'zyzz/web'
namespace({ prefix: 'shape', uri: 'http://www.w3.org/1999/xhtml' })
export const group = style({ color: 'green', selectors: { '& shape|a': { opacity: 0.25 } } })
`,
        'icon.ts': `import { style } from 'zyzz'
import { namespace } from 'zyzz/web'
namespace({ uri: 'http://www.w3.org/2000/svg' })
export const icon = style({ color: 'green', '@media (min-width: 1px)': { fill: 'blue' } })
export const wide = style({ color: 'green', '@media (min-width: 1px)': { strokeWidth: '3px' } })
`,
        'index.html': `<svg id="icon"></svg><svg id="wide"></svg><p id="html"></p><p id="group"><a></a><svg><a></a></svg></p><p id="shapes"><a></a><svg><a></a></svg></p><script type="module" src="/main.ts"></script>`,
        'main.ts': `import { style } from 'zyzz'
import { group } from './annotation'
import { icon, wide } from './icon'
import { shapes } from './shapes'
const plain = style({ color: 'green' })
const classes = { group: group(), html: icon(), icon: icon(), shapes: shapes(), wide: wide() }
for (const [id, props] of Object.entries(classes)) document.getElementById(id)!.setAttribute('class', props.className)
document.body.className = plain().className
`,
        'shapes.ts': `import { style } from 'zyzz'
import { namespace } from 'zyzz/web'
namespace({ prefix: 'shape', uri: 'http://www.w3.org/2000/svg' })
export const shapes = style({ color: 'green', selectors: { '& shape|a': { opacity: 0.25 } } })
`,
      }))
        await Fs.writeFile(Path.join(root, file), source)

      const build = await Vite.build({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [zyzz()],
        build: { minify: false },
      })
      if (!('output' in build)) throw new Error('Expected one Rollup output')

      const css = build.output.find((file) => file.fileName.endsWith('.css'))

      expect(css?.type === 'asset' ? String(css.source) : undefined)
        .toMatchInlineSnapshot(`
        "@namespace z-n1sl8brp6qy9j-1u "http://www.w3.org/1999/xhtml";@namespace z-nrb2wef17n8c77-1u "http://www.w3.org/2000/svg";@namespace z-n1n5s42e2hu63c-1u "http://www.w3.org/2000/svg";





        .z_sbydM50{color:green;}
        .z_sbydM51{& z-n1sl8brp6qy9j-1u|a{opacity:.25}}
        z-nrb2wef17n8c77-1u|*.z_vzP0V90{color:green}
        @media (width>=1px){z-nrb2wef17n8c77-1u|*.z_vzP0V91{fill:#00f}}
        @media (width>=1px){z-nrb2wef17n8c77-1u|*.z_vzP0V92{stroke-width:3px}}
        .z_qGq66u0{color:green;}
        .z_qGq66u1{& z-n1n5s42e2hu63c-1u|a{opacity:.25}}
        .z_YiE3S90{color:green;}"
      `)

      const script = build.output.find((file) => file.type === 'chunk')
      const page = await browser.newPage()

      await page.setContent(
        (await Fs.readFile(Path.join(root, 'index.html'), 'utf8')).replace(
          /<script.*/,
          '',
        ),
      )
      await page.addStyleTag({
        content: css?.type === 'asset' ? String(css.source) : '',
      })
      await page.addScriptTag({
        content: script?.type === 'chunk' ? script.code : '',
        type: 'module',
      })
      await page.locator('#icon[class]').waitFor({ state: 'attached' })

      expect(
        await page.evaluate(() => {
          const read = (selector: string, property: string) =>
            getComputedStyle(
              document.querySelector(selector)!,
            ).getPropertyValue(property)

          return {
            htmlAnchors: [
              read('#group > a', 'opacity'),
              read('#shapes > a', 'opacity'),
            ],
            icon: read('#icon', 'fill'),
            paragraph: read('#html', 'fill'),
            svgAnchors: [
              read('#group svg > a', 'opacity'),
              read('#shapes svg > a', 'opacity'),
            ],
            wide: read('#wide', 'stroke-width'),
          }
        }),
      ).toMatchInlineSnapshot(`
        {
          "htmlAnchors": [
            "0.25",
            "1",
          ],
          "icon": "rgb(0, 0, 255)",
          "paragraph": "rgb(0, 0, 0)",
          "svgAnchors": [
            "1",
            "0.25",
          ],
          "wide": "3px",
        }
      `)
    } finally {
      await browser.close()
      await Fs.rm(root, { recursive: true, force: true })
    }
  })
})
