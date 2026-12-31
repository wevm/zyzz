/**
 * Compiles every workload through one compiler in an isolated process.
 * @module
 */
import type { Rule, StyleXTransformObj } from '@stylexjs/babel-plugin'
import * as Module from 'node:module'
import * as Path from 'node:path'
import type * as Corpus from './Corpus.js'

// Node runs this file directly, so the corpus loads by its TypeScript path.
const { author, create } = (await import(
  new URL('./Corpus.ts', import.meta.url).href
)) as typeof Corpus

/** Compiled project: one stylesheet and every rewritten module. */
export type Output = {
  /** Rewritten modules by identity. */
  readonly code: ReadonlyMap<string, string>
  /** Complete stylesheet. */
  readonly css: string
}

/** A compiler under test. */
export type Lane = {
  /** Compiles a complete project for production, without reusing earlier work. */
  readonly build: (modules: Modules) => Output
  /** Drops state that a new build would not have. Runs outside timing. */
  readonly evict: () => void
  /**
   * Starts a development session that recompiles after one module changes. The output holds what
   * the development server sends again.
   */
  readonly watch: (modules: Modules) => (id: string, source: string) => Output
}

type Modules = ReadonlyMap<string, string>

const root = '/app'

/** Prepares the compiler a lane names. */
export async function lane(name: string, stylex: string): Promise<Lane> {
  if (name === 'zyzz') {
    const { Graph } = await import('zyzz/compiler')
    const Keys = (await import(
      new URL('../../dist/web/internal/Keys.js', import.meta.url).href
    )) as typeof import('../../src/web/internal/Keys.js')
    const Results = (await import(
      new URL('../../dist/compiler/internal/Results.js', import.meta.url).href
    )) as typeof import('../../src/compiler/internal/Results.js')

    const Rules = (await import(
      new URL('../../dist/compiler/internal/Rules.js', import.meta.url).href
    )) as typeof import('../../src/compiler/internal/Rules.js')

    return {
      build(modules) {
        const result = Graph.compile({
          // Zyzz's Vite plugin shares rules between modules with these options.
          [Keys.complete]: 'sorted',
          [Keys.references]: true,
          // Zyzz's Vite plugin leaves out records that bundlers never read.
          [Results.lean]: true,
          modules: Object.fromEntries(modules),
        })
        const code = new Map<string, string>()
        const rules: string[] = []

        for (const [id, module] of Object.entries(result.modules)) {
          // Reading the map parses it, as for StyleX's lanes.
          if (!module.map.mappings)
            throw new Error('Zyzz did not emit a source map.')

          code.set(id, module.code)
          rules.push(...module.css.split('\n'))
        }

        return { code, css: Rules.sheet(rules) }
      },
      // Graph.compile holds no state between calls.
      evict() {},
      watch(modules) {
        const compiler = Graph.create()
        const current = Object.fromEntries(modules)
        const compile = () =>
          compiler.compile({
            [Results.lean]: true,
            development: true,
            modules: current,
          })

        compile()

        return (id, source) => {
          current[id] = source

          // Each module has its own development stylesheet, so only one changes.
          const module = compile().modules[id]!

          if (!module.map.mappings || !module.cssMap.mappings)
            throw new Error('Zyzz did not emit source maps.')

          return { code: new Map([[id, module.code]]), css: module.css }
        }
      },
    }
  }

  // Both StyleX compilers receive the options StyleX's Vite plugin passes.
  const options = {
    runtimeInjection: false,
    treeshakeCompensation: true,
    unstable_moduleResolution: { rootDir: root, type: 'commonJS' as const },
  }

  type Transform = (
    source: string,
    filename: string,
    dev: boolean,
  ) => { readonly code: string; readonly map: unknown; readonly rules: Rule[] }

  const compiler = await (async () => {
    if (name === 'stylex-babel') {
      // Each process loads only its own compiler, so cold starts and memory stay separate.
      const Babel = await import('@babel/core')
      const { default: StylexPlugin } = await import('@stylexjs/babel-plugin')
      // The package exports a CommonJS function; its declaration uses an ESM default.
      const plugin = StylexPlugin as unknown as StyleXTransformObj
      const transform: Transform = (source, filename, dev) => {
        const result = Babel.transformSync(source, {
          babelrc: false,
          configFile: false,
          filename,
          parserOpts: { plugins: ['typescript', 'jsx'] },
          plugins: [[StylexPlugin, { ...options, dev }]],
          sourceMaps: true,
        })!

        return {
          code: result.code!,
          map: result.map,
          rules: (result.metadata as { stylex?: Rule[] }).stylex ?? [],
        }
      }

      return {
        evict() {},
        process: (rules: Rule[]) => plugin.processStylexRules(rules),
        transform,
      }
    }

    const plugin = Module.createRequire(import.meta.url)(
      Path.join(stylex, 'packages/@stylexjs/rust-plugin'),
    ) as {
      processStylexRules: (rules: Rule[]) => string
      transformSync: (
        source: string,
        options: object,
      ) => { code: string; map: unknown; metadata: { stylex: Rule[] } }
    }
    const transform: Transform = (source, filename, dev) => {
      const result = plugin.transformSync(source, {
        ...options,
        dev,
        filename,
        flow: false,
        sourceMaps: true,
      })

      return {
        code: result.code,
        // Reading the map parses it, as StyleX's bundler plugins do.
        map: result.map,
        rules: result.metadata.stylex,
      }
    }

    return {
      // Compiled rules persist per option set, in a four-entry least-recently-used cache.
      // Four other sets push out the measured one, so a build starts as in a new process.
      evict() {
        for (const styleResolution of [
          'application-order',
          'property-specificity',
        ])
          for (const enableLogicalStylesPolyfill of [false, true])
            plugin.transformSync(author('stylex', evictor, 'Evict'), {
              ...options,
              dev: false,
              enableFontSizePxToRem: true,
              enableLogicalStylesPolyfill,
              filename: `${root}/src/Evict.tsx`,
              styleResolution,
            })
      },
      process: (rules: Rule[]) => plugin.processStylexRules(rules),
      transform,
    }
  })()

  const start = (modules: Modules, dev: boolean) => {
    const code = new Map<string, string>()
    const rules = new Map<string, Rule[]>()
    const update = (id: string, source: string) => {
      const result = compiler.transform(source, Path.join(root, id), dev)

      if (!result.map) throw new Error('StyleX did not emit a source map.')

      code.set(id, result.code)
      rules.set(id, result.rules)
    }

    for (const [id, source] of modules) update(id, source)

    return {
      code,
      // One stylesheet orders the rules of every module, in development too.
      css: () => compiler.process(Array.from(rules.values()).flat()),
      update,
    }
  }

  return {
    build(modules) {
      const project = start(modules, false)

      return { code: project.code, css: project.css() }
    },
    evict: compiler.evict,
    watch(modules) {
      const project = start(modules, true)

      project.css()

      return (id, source) => {
        project.update(id, source)

        return {
          code: new Map([[id, project.code.get(id)!]]),
          css: project.css(),
        }
      }
    },
  }
}

const evictor = [{ base: { color: 'red' }, conditions: {} }]

/** Writes a workload's modules in the lane's authoring syntax. */
export function sources(workload: Corpus.Workload, name: string): Modules {
  const library = name === 'vite' || name === 'zyzz' ? name : 'stylex'

  return new Map(
    workload.components.map((component, index) => [
      `src/Component${index}.tsx`,
      author(library, component, `Component${index}`),
    ]),
  )
}

/** Samples an operation until it has enough time and iterations, in milliseconds. */
function sample(options: sample.Options): readonly number[] {
  const samples: number[] = []

  for (const [time, iterations, keep] of [
    [options.warmup, 3, false],
    [options.time, 10, true],
  ] as const) {
    const started = performance.now()

    for (
      let index = 0;
      index < iterations || performance.now() - started < time;
      index++
    ) {
      const run = options.prepare()
      const before = performance.now()

      run()

      if (keep) samples.push(performance.now() - before)
    }
  }

  return samples
}

/** Sampling contracts. */
declare namespace sample {
  /** Durations in milliseconds, and the measured operation. */
  type Options = {
    /** Builds one operation outside timing. */
    readonly prepare: () => () => void
    /** Minimum sampled duration. */
    readonly time: number
    /** Minimum discarded duration. */
    readonly warmup: number
  }
}

if (process.argv[1] === import.meta.filename) {
  const [, , mode, name, stylex, filter] = process.argv as string[] as [
    string,
    string,
    'cold' | 'warm',
    string,
    string,
    string,
  ]

  const workloads = filter.split(',').map((entry) => create(entry, stylex))

  if (mode === 'cold') {
    const modules = sources(workloads[0]!, name)
    const started = performance.now()
    const compiler = await lane(name, stylex)
    const loaded = performance.now()

    compiler.build(modules)

    console.log(
      JSON.stringify({
        build: performance.now() - loaded,
        load: loaded - started,
        // Kilobytes on every platform Node supports.
        memory: process.resourceUsage().maxRSS,
      }),
    )
  } else {
    const compiler = await lane(name, stylex)
    let serial = 0
    const time = Number(process.env.STYLEX_BENCH_TIME ?? 1000)

    for (const workload of workloads) {
      const modules = sources(workload, name)
      // A trailing comment makes each source new, so no compiler answers from its last parse.
      const fresh = () => {
        const suffix = `// ${++serial}\n`

        return new Map(
          Array.from(modules, ([id, source]) => [id, source + suffix]),
        )
      }

      const build = sample({
        prepare() {
          const input = fresh()

          compiler.evict()

          return () => compiler.build(input)
        },
        time,
        warmup: time / 2,
      })
      const edit = (() => {
        // A single module recompiles in full, which the build already measures.
        if (workload.components.length === 1) return undefined

        const update = compiler.watch(modules)
        const middle = Math.floor(workload.components.length / 2)
        const id = `src/Component${middle}.tsx`
        const [first, ...rest] = workload.components[middle]!

        return sample({
          prepare() {
            // Each edit writes a new value, so no compiler has seen the declaration.
            const minHeight = `${++serial}.5px`
            const source = author(
              name === 'zyzz' ? 'zyzz' : 'stylex',
              [{ ...first!, base: { ...first!.base, minHeight } }, ...rest],
              `Component${middle}`,
            )

            return () => update(id, source)
          },
          time,
          warmup: time / 2,
        })
      })()

      console.log(JSON.stringify({ build, edit, workload: workload.name }))
    }
  }
}
