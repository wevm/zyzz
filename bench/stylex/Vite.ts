/**
 * Builds a React application with Vite and each library's own plugin.
 * @module
 */
import * as Fs from 'node:fs'
import * as Module from 'node:module'
import * as Path from 'node:path'
import * as Vite from 'vite'
import * as Zlib from 'node:zlib'
import type * as Corpus from './Corpus.js'
import type * as Worker from './Worker.js'

// Node runs this file directly, so its neighbors load by their TypeScript paths.
const { create } = (await import(
  new URL('./Corpus.ts', import.meta.url).href
)) as typeof Corpus
const { sources } = (await import(
  new URL('./Worker.ts', import.meta.url).href
)) as typeof Worker

/** Writes one application, builds it for production, and reads the files a browser loads. */
export async function build(options: build.Options): Promise<build.ReturnType> {
  const { lane, stylex, workload } = options
  const repository = Path.resolve(import.meta.dirname, '../..')
  const directory = process.cwd()
  const root = Fs.mkdtempSync(Path.join(repository, '.fixture-stylex-'))
  const names = workload.components.map((_, index) => `Component${index}`)
  const files = {
    'index.html':
      '<!doctype html><html><head><title>App</title></head><body><main></main><script type="module" src="/src/main.tsx"></script></body></html>',
    'package.json': '{"private":true,"type":"module"}',
    // StyleX adds its rules to a stylesheet the application already emits.
    'src/app.css': 'body { margin: 0; }',
    'src/main.tsx': `import './app.css'\nimport { createRoot } from 'react-dom/client'\n${names
      .map((name) => `import { ${name} } from './${name}.tsx'\n`)
      .join(
        '',
      )}\ncreateRoot(document.querySelector('main')!).render(<>${names.map((name) => `<${name} />`).join('')}</>)\n`,
    'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx"}}',
    ...Object.fromEntries(sources(workload, lane)),
  }

  try {
    Fs.mkdirSync(Path.join(root, 'node_modules'))
    Fs.mkdirSync(Path.join(root, 'src'))
    Fs.symlinkSync(repository, Path.join(root, 'node_modules/zyzz'))
    Fs.symlinkSync(
      Path.join(stylex, 'node_modules/@stylexjs'),
      Path.join(root, 'node_modules/@stylexjs'),
    )

    for (const [name, content] of Object.entries(files))
      Fs.writeFileSync(Path.join(root, name), content)

    // StyleX resolves its Rust compiler from the working directory.
    process.chdir(root)

    const started = performance.now()

    // Loading the plugin counts, because each command line build pays for it.
    await Vite.build({
      build: { reportCompressedSize: false },
      configFile: false,
      logLevel: 'error',
      plugins: [await plugin(lane, stylex)],
      root,
    })

    const duration = performance.now() - started
    const assets = Path.join(root, 'dist/assets')
    const read = (extension: string) =>
      Fs.readdirSync(assets)
        .filter((file) => file.endsWith(extension))
        .map((file) => Fs.readFileSync(Path.join(assets, file), 'utf8'))
        .join('\n')

    return { css: read('.css'), duration, javascript: read('.js') }
  } finally {
    process.chdir(directory)
    Fs.rmSync(root, { force: true, recursive: true })
  }
}

/** Application build contracts. */
export declare namespace build {
  /** The application and the plugin that builds it. */
  type Options = {
    /** Compiler lane, or `vite` for an application without styles. */
    readonly lane: string
    /** StyleX checkout that supplies its plugin, compilers, and runtime. */
    readonly stylex: string
    /** Components the application renders in order. */
    readonly workload: Corpus.Workload
  }

  /** Delivered text and elapsed time. */
  type ReturnType = {
    /** Every emitted stylesheet. */
    readonly css: string
    /** Milliseconds from loading the plugin to the last written file. */
    readonly duration: number
    /** Every emitted script. */
    readonly javascript: string
  }
}

/** Loads the Vite plugin a library documents, with the options the compiler lanes use. */
async function plugin(
  lane: string,
  stylex: string,
): Promise<Vite.PluginOption> {
  if (lane === 'vite') return undefined
  if (lane === 'zyzz') return (await import('zyzz/vite')).zyzz()

  const { default: unplugin } = Module.createRequire(import.meta.url)(
    Path.join(stylex, 'packages/@stylexjs/unplugin'),
  ) as { default: { vite: (options: object) => Vite.PluginOption } }

  return unplugin.vite({
    compiler: lane === 'stylex-rust' ? 'rust' : 'babel',
    dev: false,
    useCSSLayers: false,
  })
}

if (process.argv[1] === import.meta.filename) {
  const [, , lane, stylex, name] = process.argv as string[] as [
    string,
    string,
    string,
    string,
    string,
  ]
  const output = await build({
    lane,
    stylex,
    workload: create(name, stylex),
  })

  console.log(
    JSON.stringify({
      css: Zlib.gzipSync(output.css).length,
      duration: output.duration,
      javascript: Zlib.gzipSync(output.javascript).length,
    }),
  )
}
