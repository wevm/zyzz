/**
 * Bundles the modules that compiler hosts load at startup into one file after zile, since Node
 * spends most of a short process resolving and reading separate modules.
 * @module
 */
import * as Esbuild from 'esbuild'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import * as Url from 'node:url'

const root = Path.resolve(import.meta.dirname, '..')
const source = Path.join(root, 'src')

// These define errors and symbols, so each keeps its path and re-exports the bundle's copy.
const modules = [
  'compiler/Graph',
  'compiler/index',
  'compiler/internal/Context',
  'compiler/internal/Edits',
  'compiler/internal/ExtractError',
  'compiler/internal/Results',
  'compiler/internal/Stylesheets',
  'compiler/Native',
  'compiler/Source',
  'compiler/Transform',
]

// Failures, native options, and extracted definitions alone need these, which load the authoring
// runtime. Node resolves them to the modules that other entrypoints import.
const deferred = [
  'compiler/internal/Wire',
  'react-native/internal/StyleSheetErrors',
  'react-native/internal/VariantsErrors',
  'web/Css',
  'web/internal/Wire',
]

// Runtime entrypoints read these symbols too, and browser bundles cannot load the compiler.
const shared = 'web/internal/Keys'

// The addon resolves from two levels below the package root, which this path keeps.
const output = 'compiler/bundle'

/** Names a source module without its extension, relative to the source directory. */
function name(path: string) {
  return Path.relative(source, path)
    .split(Path.sep)
    .join('/')
    .replace(/\.[jt]s$/, '')
}

/** The specifier of one built module in another. */
function specifier(from: string, to: string) {
  const path = Path.posix.relative(Path.posix.dirname(from), `${to}.js`)

  return path.startsWith('.') ? path : `./${path}`
}

const names = new Map(
  await Promise.all(
    modules.map(async (module) => {
      const url = Url.pathToFileURL(Path.join(root, 'dist', `${module}.js`))

      return [module, Object.keys((await import(url.href)) as object)] as const
    }),
  ),
)
const alias = (module: string, key: string) =>
  `${module.replaceAll('/', '_')}$${key}`

const result = await Esbuild.build({
  bundle: true,
  format: 'esm',
  metafile: true,
  outfile: Path.join(root, 'dist', `${output}.js`),
  packages: 'external',
  platform: 'node',
  plugins: [
    {
      name: 'zyzz:compiler',
      setup(build) {
        build.onResolve({ filter: /^\./ }, (options) => {
          const path = name(Path.resolve(options.resolveDir, options.path))

          return path === shared
            ? { external: true, path: specifier(output, path) }
            : { path: Path.join(source, `${path}.ts`) }
        })

        build.onLoad({ filter: /\.ts$/ }, async (options) => {
          const code = await Fs.readFile(options.path, 'utf8')
          // Lines stay in place, so maps name the right source.
          const contents = code.replace(
            /^import \* as (\w+) from '(\.[^']+)'$/gm,
            (statement, binding: string, path: string) => {
              const module = name(
                Path.resolve(Path.dirname(options.path), path),
              )
              if (!deferred.includes(module)) return statement

              return `const ${binding} = new Proxy({}, { get: (_, key) => createRequire(import.meta.url)('${specifier(output, module)}')[key] }) as typeof import('${path}')`
            },
          )

          return {
            contents:
              contents === code
                ? code
                : `${contents}\nimport { createRequire } from 'node:module'\n`,
            loader: 'ts',
          }
        })
      },
    },
  ],
  sourcemap: true,
  stdin: {
    contents: [...names]
      .map(
        ([module, keys]) =>
          `export { ${keys.map((key) => `${key} as ${alias(module, key)}`).join(', ')} } from './${module}.js'`,
      )
      .join('\n'),
    resolveDir: source,
  },
  target: 'esnext',
  write: false,
})

// A second copy of a symbol would not match the one that other modules use.
for (const path of Object.keys(result.metafile.inputs)) {
  if (path === '<stdin>') continue

  const module = name(Path.resolve(path))
  const text = await Fs.readFile(Path.resolve(path), 'utf8')

  if (!modules.includes(module) && /= Symbol\(/.test(text))
    throw new Error(`The compiler bundle would copy the symbols of ${module}.`)
}

for (const file of result.outputFiles)
  await Fs.writeFile(file.path, file.contents)

for (const [module, keys] of names) {
  const path = Path.join(root, 'dist', `${module}.js`)

  await Fs.rm(path, { force: true })
  await Fs.rm(`${path}.map`, { force: true })
  await Fs.writeFile(
    path,
    `export { ${keys.map((key) => `${alias(module, key)} as ${key}`).join(', ')} } from '${specifier(module, output)}'\n`,
  )
}
