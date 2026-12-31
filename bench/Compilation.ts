/**
 * Compiles shared literal workloads through real styling-library adapters.
 * @module
 */
import * as Babel from '@babel/core'
import * as Panda from '@pandacss/dev/node'
import * as PandaTransformer from '@pandacss/transformer'
import StylexPlugin, {
  type Rule,
  type StyleXTransformObj,
} from '@stylexjs/babel-plugin'
import * as Static from '@tamagui/static'
import { vanillaExtractPlugin } from '@vanilla-extract/esbuild-plugin'
import * as Esbuild from 'esbuild'
import * as LightningCss from 'lightningcss'
import * as Fs from 'node:fs/promises'
import * as Module from 'node:module'
import * as Path from 'node:path'
import * as Tailwind from 'tailwindcss'
import { Style } from 'zyzz'
import { Graph } from 'zyzz/compiler'
import { Css } from 'zyzz/web'
import * as Rules from '../src/compiler/internal/Rules.js'
import * as Keys from '../src/web/internal/Keys.js'
import * as Corpus from './Corpus.js'

/** Loaded Tamagui config and component state that compilation consumes unchanged. */
export type TamaguiProject = {
  /** Persisted plan cache identity, or `null` to lower every module. */
  readonly cacheStamp: string | null
  /** Evaluated project state. */
  readonly projectInfo: {
    /** Evaluated config, whose generated CSS includes theme scopes and the design-system base. */
    readonly tamaguiConfig: { getCSS(): string }
  }
}

/** The `@tamagui/static` compiler surface the Tamagui lane consumes. */
type TamaguiStatic = {
  /** Host-resolved frontend; each instance starts with an empty module session. */
  CompilerFrontend: new () => {
    /** Lowers one module against a loaded project. */
    compile(input: {
      id: string
      load: (id: string) => Promise<string | null>
      project: TamaguiProject
      resolve: (
        specifier: string,
        importer: string,
      ) => Promise<{ id: string } | null>
      root: string
      source: string
      target: 'web'
    }): Promise<{
      output: { code: string }
      plan: { css: string; stats: { bailed: number; flattened: number } }
    }>
  }
  /** Bundles and evaluates the config, then resolves component modules. */
  loadCompilerProject(input: {
    generation: string
    options: { components: readonly string[]; config: string }
    rebuild?: boolean | undefined
    resolveComponents: (
      names: readonly string[],
    ) => Promise<readonly { id: string; moduleName: string }[]>
    root: string
    target: 'web'
  }): Promise<TamaguiProject>
}

// Published declarations re-export extensionless paths, which NodeNext resolves to no members.
const TamaguiStatic = Static as unknown as TamaguiStatic

/** CSS and the browser bundle that supplies every component's class names. */
export type Bundle = {
  /** Minified emitted stylesheet; no source maps or reset. */
  css: string
  /** Minified client bundle including required runtime helpers. */
  javascript: string
}

/** Ordered compiler adapters; no synthetic replacements or runtime injection lanes. */
export const compilers = {
  panda,
  stylex,
  tailwind,
  tamagui,
  'vanilla-extract': vanillaExtract,
  zyzz,
  'zyzz-source': zyzzSource,
}

/** Writes real compiler inputs from a shared deterministic literal workload. */
export async function create(
  workload: Corpus.Case,
  options: create.Options = {},
): Promise<Fixture> {
  const directory = await Fs.mkdtemp(Path.resolve('.fixture-compilation-'))

  // Package-relative file identities must not depend on the random temporary root.
  await Fs.writeFile(
    Path.join(directory, 'package.json'),
    JSON.stringify({
      name: 'benchmark-fixture',
      private: true,
      type: 'module',
    }),
  )

  const styles = Corpus.styles(workload)
  const names = styles.map((_, index) => `card${index}`)

  await Fs.writeFile(
    Path.join(directory, 'styles.css.ts'),
    `import { style } from '@vanilla-extract/css';\n${styles
      .map(
        (style, index) =>
          `const ${names[index]} = style(${JSON.stringify(style)});`,
      )
      .join('\n')}\nexport const classes = [${names.join(',')}];`,
  )
  await Fs.writeFile(
    Path.join(directory, 'panda.config.ts'),
    `export default { include: ['./panda.ts'], outdir: 'styled-system', preflight: false, presets: ['@pandacss/preset-base'], theme: {} }`,
  )
  await Fs.writeFile(
    Path.join(directory, 'panda.ts'),
    `import { css } from './styled-system/css'; export const classes = [${styles.map((style) => `css(${JSON.stringify(style)})`).join(',')}];`,
  )
  // Empty token scales and themes leave raw CSS values unconverted.
  await Fs.writeFile(
    Path.join(directory, 'tamagui.config.ts'),
    `import { createTamagui, createTokens } from '@tamagui/core'\n\nexport default createTamagui({ media: {}, settings: {}, shorthands: {}, themes: {}, tokens: createTokens({ color: {}, radius: {}, size: {}, space: {}, zIndex: {} }) })\n`,
  )

  // Inline style props let the compiler flatten every element to a host element.
  const tamagui = `import { View } from '@tamagui/core'\n\nexport const classes = [\n${styles
    .map(
      (style) =>
        `  <View ${Object.entries<unknown>(style)
          .map(([key, value]) => {
            if (typeof value !== 'string' && typeof value !== 'number')
              throw new Error('Comparison fixtures require scalar values.')

            return `${key}={${JSON.stringify(value)}}`
          })
          .join(' ')} />,`,
    )
    .join('\n')}\n].map((element) => element.props.className)\n`

  await Fs.writeFile(Path.join(directory, 'tamagui.tsx'), tamagui)

  // Config bundling and evaluation run once per fixture, as in one plugin build.
  const project = await tamaguiProject(directory)

  return {
    count: workload.count,
    directory,
    // Private definitions match the other fixtures, and the reads follow initialization.
    source: `import { style } from 'zyzz'\n\nnamespace styles {\n${styles
      .map(
        (style, index) =>
          `  export const ${names[index]} = style(${JSON.stringify(style)})`,
      )
      .join(
        '\n\n',
      )}\n}\n\nexport const classes = [${names.map((name) => `styles.${name}().className`).join(', ')}]\n`,
    stylex: `import * as stylex from '@stylexjs/stylex';
      const styles = stylex.create(${JSON.stringify(Object.fromEntries(styles.map((style, index) => [names[index], style])))});
      export const classes = [${names.map((name) => `stylex.props(styles.${name}).className`).join(',')}];`,
    tailwind: styles.map((style) =>
      Object.entries<unknown>(style)
        .map(([key, value]) => {
          if (typeof value !== 'string' && typeof value !== 'number')
            throw new Error('Comparison fixtures require scalar values.')

          return `[${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${value}]`
        })
        .join(' '),
    ),
    tamagui: { project, source: tamagui },
    targets: Object.freeze({ ...(options.targets ?? minification.targets) }),
    workload,
    zyzz: Style.define(
      Object.fromEntries(styles.map((style, index) => [names[index]!, style])),
    ),
  }
}

/** Shared CSS processing configuration for a complete literal comparison. */
export declare namespace create {
  /** Optional targets; omitted values use the reproducible literal baseline. */
  type Options = minify.Options
}

/** Prepared equivalent inputs; preparation is outside measured compilation. */
export type Fixture = {
  /** Number of authored components. */
  count: number
  /** Real temporary source directory. */
  directory: string
  /** Authored Zyzz module with private definitions and applied class names. */
  source: string
  /** Literal StyleX source. */
  stylex: string
  /** Tailwind candidates, including repeated uses. */
  tailwind: readonly string[]
  /** Authored Tamagui module and its loaded compiler project. */
  tamagui: {
    /** Evaluated config and components; loading is outside compilation timing. */
    project: TamaguiProject
    /** Inline-prop `View` elements whose flattened class names are exported. */
    source: string
  }
  /** Immutable CSS targets shared by every adapter in this fixture. */
  readonly targets: Readonly<LightningCss.Targets>
  /** Workload metadata and the browser reference input. */
  workload: Corpus.Case
  /** Validated literal data; definition preparation is outside compilation timing. */
  zyzz: Style.Definition
}

/** Bundles actual browser exports and their required runtime dependencies. */
export async function javascript(
  source: string,
  options: javascript.Options = {},
): Promise<string> {
  const result = await Esbuild.build({
    bundle: true,
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    format: 'iife',
    globalName: 'fixture',
    jsx: 'automatic',
    legalComments: 'none',
    minify: true,
    platform: 'browser',
    plugins: [
      ...(options.plugins ?? []),
      // Compiled Zyzz modules import helpers from source, so no package build is required.
      {
        name: 'zyzz-runtime',
        setup(build) {
          build.onResolve({ filter: /^zyzz\/runtime$/ }, () => ({
            path: Path.resolve('src/runtime/index.ts'),
          }))
        },
      },
    ],
    resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json'],
    stdin: {
      contents: source,
      loader: 'tsx',
      resolveDir: process.cwd(),
      sourcefile: 'fixture.ts',
    },
    write: false,
  })

  return result.outputFiles[0]!.text
}

/** Browser bundling options shared by the compiler comparison adapters. */
export declare namespace javascript {
  /** Optional source transforms included in compilation timing and client output. */
  type Options = {
    /** Official compiler plugins applied before bundling and minification. */
    plugins?: Esbuild.Plugin[] | undefined
  }
}

/** Fixed benchmark processing settings; these are not package support requirements. */
export const minification = {
  filename: 'styles.css',
  minify: true,
  sourceMap: false,
  targets: { chrome: 120 << 16, firefox: 128 << 16, safari: 17 << 16 },
}

/** Applies the same final CSS processing to every compiler's emitted stylesheet. */
export function minify(css: string, options: minify.Options = {}): string {
  return Buffer.from(
    LightningCss.transform({
      ...minification,
      code: Buffer.from(css),
      targets: options.targets ?? minification.targets,
    }).code,
  ).toString()
}

/** Explicit final-processing targets shared by each comparison workload. */
export declare namespace minify {
  /** Defaults to the existing literal browser baseline. */
  type Options = {
    /** Browser feature targets for the complete matched comparison. */
    readonly targets?: LightningCss.Targets | undefined
  }
}

/** Runs Panda's config loading, code generation, extraction, and browser bundling. */
export async function panda(fixture: Fixture): Promise<Bundle> {
  const driver = await Panda.createNodeDriver({
    cwd: fixture.directory,
  })

  driver.codegen()
  driver.parseFiles()

  const file = Path.join(fixture.directory, 'panda.css')

  driver.writeCss({ cwd: fixture.directory, outfile: file })

  return {
    css: minify(await Fs.readFile(file, 'utf8'), { targets: fixture.targets }),
    javascript: await javascript(
      `export { classes } from ${JSON.stringify(Path.join(fixture.directory, 'panda.ts'))};`,
      { plugins: [PandaTransformer.esbuild({ compiler: driver.compiler })] },
    ),
  }
}

/** Runs Babel extraction, StyleX rule processing, and a real browser bundle. */
export async function stylex(fixture: Fixture): Promise<Bundle> {
  const result = Babel.transformSync(fixture.stylex, {
    babelrc: false,
    configFile: false,
    filename: Path.join(fixture.directory, 'styles.ts'),
    plugins: [[StylexPlugin, { dev: false, runtimeInjection: false }]],
  })

  const metadata = result?.metadata as { stylex?: Rule[] } | undefined
  if (!result?.code || !metadata?.stylex?.length)
    throw new Error('StyleX did not emit a module and CSS rules.')

  // The package exports a CommonJS function; its declaration uses an ESM default.
  const plugin = StylexPlugin as unknown as StyleXTransformObj

  return {
    css: minify(plugin.processStylexRules(metadata.stylex), {
      targets: fixture.targets,
    }),
    javascript: await javascript(result.code),
  }
}

/** Builds Tailwind utilities from prepared candidates; excludes content scanning. */
export async function tailwind(fixture: Fixture): Promise<Bundle> {
  const compiler = await Tailwind.compile('@tailwind utilities;')

  return {
    css: minify(
      compiler.build(fixture.tailwind.flatMap((value) => value.split(' '))),
      { targets: fixture.targets },
    ),
    javascript: await javascript(
      `export const classes = ${JSON.stringify(fixture.tailwind)};`,
    ),
  }
}

/** Lowers the authored module with a fresh Tamagui compiler frontend and bundles the flattened result. */
export async function tamagui(fixture: Fixture): Promise<Bundle> {
  const output = await tamaguiModule({
    count: fixture.count,
    directory: fixture.directory,
    project: fixture.tamagui.project,
    source: fixture.tamagui.source,
  })

  return {
    // Per-module atomic rules only. The config's design-system base, such as
    // `:where(.is_View)` flex defaults, is a reset and stays excluded like every lane's.
    css: minify(output.css, { targets: fixture.targets }),
    javascript: await javascript(output.code),
  }
}

/** Lowers `tamagui.tsx` with a fresh compiler frontend and requires every element to flatten. */
export async function tamaguiModule(
  options: tamaguiModule.Options,
): Promise<tamaguiModule.ReturnType> {
  const result = await new TamaguiStatic.CompilerFrontend().compile({
    id: Path.join(options.directory, 'tamagui.tsx'),
    // The module imports only the configured component package, which needs no host resolution.
    load: async () => null,
    // A null stamp disables the persisted plan cache, so every call lowers the module.
    project: { ...options.project, cacheStamp: null },
    resolve: async () => null,
    root: options.directory,
    source: options.source,
    target: 'web',
  })

  const stats = result.plan.stats
  if (stats.bailed || stats.flattened !== options.count)
    throw new Error(
      `Tamagui left ${options.count - stats.flattened} of ${options.count} elements on the runtime path.`,
    )

  return { code: result.output.code, css: result.plan.css }
}

/** One authored Tamagui module and the project that lowers it. */
export declare namespace tamaguiModule {
  /** Fixture inputs; the project is loaded outside this call. */
  type Options = {
    /** Elements that must flatten to host elements. */
    readonly count: number
    /** Fixture root holding `tamagui.tsx` and its config. */
    readonly directory: string
    /** Loaded config and component state. */
    readonly project: TamaguiProject
    /** Authored module source. */
    readonly source: string
  }
  /** Rewritten module and its atomic rules. */
  type ReturnType = {
    /** Module with flattened host elements. */
    readonly code: string
    /** Atomic rules for the module's elements. */
    readonly css: string
  }
}

/** Bundles and evaluates a fixture's `tamagui.config.ts` and resolves its component package. */
export async function tamaguiProject(
  directory: string,
  options: tamaguiProject.Options = {},
): Promise<TamaguiProject> {
  const require = Module.createRequire(Path.join(directory, 'package.json'))

  return TamaguiStatic.loadCompilerProject({
    generation: 'benchmark',
    options: { components: ['@tamagui/core'], config: 'tamagui.config.ts' },
    rebuild: options.rebuild,
    async resolveComponents(modules) {
      return modules.map((moduleName) => ({
        id: require.resolve(moduleName),
        moduleName,
      }))
    },
    root: directory,
    target: 'web',
  })
}

/** Project loading options. */
export declare namespace tamaguiProject {
  /** Defaults reuse a project this process already evaluated. */
  type Options = {
    /** Re-evaluates the config instead of reusing this process's loaded project. */
    readonly rebuild?: boolean | undefined
  }
}

/** Runs vanilla-extract's official esbuild integration with fresh compiler state. */
export async function vanillaExtract(fixture: Fixture): Promise<Bundle> {
  const result = await Esbuild.build({
    absWorkingDir: fixture.directory,
    bundle: true,
    entryPoints: [Path.join(fixture.directory, 'styles.css.ts')],
    format: 'iife',
    globalName: 'fixture',
    legalComments: 'none',
    minify: true,
    outfile: Path.join(fixture.directory, 'out.js'),
    plugins: [vanillaExtractPlugin({ identifiers: 'short' })],
    write: false,
  })

  const css = result.outputFiles.find((file) =>
    file.path.endsWith('.css'),
  )?.text
  const javascript = result.outputFiles.find((file) =>
    file.path.endsWith('.js'),
  )?.text
  if (!css || !javascript)
    throw new Error('vanilla-extract did not emit CSS and JavaScript.')

  return { css: minify(css, { targets: fixture.targets }), javascript }
}

/** Compiles independent component applications and bundles their static class exports. */
export async function zyzz(fixture: Fixture): Promise<Bundle> {
  const output = Css.compile({
    cssOutput: 'grouped',
    composition: 'independent',
    styles: fixture.zyzz,
  })

  return {
    css: minify(output.css, { targets: fixture.targets }),
    javascript: await javascript(
      `export const classes = ${JSON.stringify(fixture.zyzz.styles.map(({ name }) => output.classes[name]))};`,
    ),
  }
}

/** Compiles one authored module as complete production builds do, into one stylesheet. */
export function zyzzModule(options: zyzzModule.Options): {
  /** Transformed module. */
  code: string
  /** Stylesheet before minification. */
  css: string
} {
  const output = Graph.compile({
    composition: 'independent',
    cssOutput: options.cssOutput,
    modules: { 'app/styles.ts': options.source },
    [Keys.complete]: 'sorted',
  }).modules['app/styles.ts']!

  return { code: output.code, css: Rules.sheet(output.css.split('\n')) }
}

/** Authored module compilation contracts. */
export declare namespace zyzzModule {
  /** One authored module and its class granularity. */
  type Options = {
    /** One class per declaration, or one per definition. */
    readonly cssOutput: 'atomic' | 'grouped'
    /** Authored module text. */
    readonly source: string
  }
}

/** Transforms the authored module with independent atomic output and bundles its client code. */
export async function zyzzSource(fixture: Fixture): Promise<Bundle> {
  const output = zyzzModule({ cssOutput: 'atomic', source: fixture.source })

  return {
    css: minify(output.css, { targets: fixture.targets }),
    javascript: await javascript(output.code),
  }
}
