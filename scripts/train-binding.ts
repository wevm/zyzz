/**
 * Trains the instrumented native addon for `scripts/build-binding.ts`. Every authored module of
 * the examples, site, and test fixtures passes through each compiler operation a host calls, and
 * the addon writes its profile when this process exits. `--startup <example>` compiles one
 * example of the guides once instead, as a production build does, so the profile names the
 * functions of a short process. `--list` prints those examples.
 * @module
 */
import * as Fs from 'node:fs'
import * as Module from 'node:module'
import * as Path from 'node:path'

type Binding = {
  readonly call: (operation: string, input: string) => string
  readonly Graph: new () => { readonly compile: (input: string) => string }
}

const root = Path.resolve(import.meta.dirname, '..')
const require = Module.createRequire(import.meta.url)
// `binding/` can hold addons for other platforms, so the build names the one it instrumented.
const addon = process.argv[2]

if (!addon || !Fs.existsSync(addon))
  throw new Error('Pass the instrumented addon path to train it.')

const binding = require(addon) as Binding
let modules: Record<string, string> = Object.create(null)

// Installed dependencies, build output, tests, and benchmarks stay out of the corpus.
function collect(directory: string): void {
  for (const entry of Fs.readdirSync(Path.join(root, directory), {
    withFileTypes: true,
  })) {
    const path = `${directory}/${entry.name}`

    if (entry.isDirectory()) {
      if (!/^(\.|dist$|node_modules$)/.test(entry.name)) collect(path)
      continue
    }

    if (!/\.tsx?$/.test(entry.name) || /\.(test|bench)/.test(entry.name))
      continue

    const source = Fs.readFileSync(Path.join(root, path), 'utf8')

    // Applications import their configured helpers from `zyzz.config`.
    if (/from '[./]*zyzz/.test(source)) modules[path] = source
  }
}

for (const directory of ['examples', 'site/src', 'test/fixtures'])
  collect(directory)

const plain: Record<string, string> = Object.create(null)

// Projects without a configuration use the least of the compiler, as these guides show them.
for (const guide of ['conditions', 'styling', 'variants']) {
  const text = Fs.readFileSync(
    Path.join(root, `site/src/content/docs/guides/${guide}.mdx`),
    'utf8',
  )
  const blocks = Array.from(text.matchAll(/^```tsx?[^\n]*\n(.*?)^```/gms))

  for (const [index, [, source]] of blocks.entries())
    if (/^import .* from 'zyzz'$/m.test(source!) && !/@noErrors/.test(source!))
      plain[`${guide}/${index}.tsx`] = source!
}

if (process.argv.includes('--list')) {
  console.log(Object.keys(plain).join('\n'))
  process.exit()
}

const flag = process.argv.indexOf('--startup')
const startup = flag !== -1

if (startup)
  // Larger graphs compile in parallel, so a startup compiles copies.
  modules = Object.fromEntries(
    Array.from({ length: 48 }, (_, copy) => [
      `${copy}.tsx`,
      plain[process.argv[flag + 1]!]!,
    ]),
  )
// Applications hold more modules and distinct rules than the examples, so those repeat with other
// lengths.
else
  for (let copy = 0; copy < 16; copy++)
    for (const [id, source] of Object.entries(plain))
      modules[`${copy}/${id}`] = lengthen(source, copy)

// Hosts pass the source after a NUL, with the options a bundler plugin chooses.
const variants = [
  {},
  { composition: 'independent' },
  { cssOutput: 'grouped', development: true },
] as const

for (const [moduleId, source] of Object.entries(startup ? {} : modules)) {
  for (const options of variants)
    binding.call(
      'transform.compile',
      `${JSON.stringify({ ...options, moduleId })}\0${source}`,
    )

  binding.call(
    'native.compile',
    JSON.stringify({ colorScheme: 'light', moduleId, source }),
  )
  binding.call('source.extract', JSON.stringify({ moduleId, source }))
}

// Bundler plugins scan sources, resolve their imports, and compile them as one graph.
const { modules: scans } = JSON.parse(
  binding.call('source.scan', input({}, modules)),
) as {
  modules: Record<
    string,
    { imports: readonly (readonly [string, ...number[]])[] }
  >
}
const imports = Object.fromEntries(
  Object.entries(scans).map(([id, scan]) => [
    id,
    Object.fromEntries(
      scan.imports.map(([specifier]) => [specifier, resolve(id, specifier)]),
    ),
  ]),
)
const graphs = [
  { complete: 'sorted', lean: true, references: true, shared: 'all' },
  { complete: true, references: true, shared: 'all' },
  { development: true, lean: true, shared: 'all' },
] as const

for (const options of startup ? graphs.slice(0, 1) : graphs)
  // Development servers compile again after each edit.
  link(options, modules, startup ? 0 : 16)

// Small projects skip much of what the corpus uses, such as themes and imports. Modules that need
// others fail, which trains diagnostics.
if (!startup)
  for (const [id, source] of Object.entries(modules))
    for (const options of graphs)
      binding.call('graph.compile', input(options, { [id]: source }))

/** Compiles a graph without the modules that need uncompiled packages, and edits some of them. */
function link(
  options: (typeof graphs)[number],
  modules: Readonly<Record<string, string>>,
  edits: number,
): void {
  const linked = { ...options, imports }
  const failure = JSON.parse(
    binding.call('graph.compile', input(linked, modules)).split('\0', 1)[0]!,
  ) as { error?: { diagnostics?: readonly { source: string }[] } }

  if (!failure.error) {
    const graph = new binding.Graph()

    graph.compile(input(linked, modules))

    // Later snapshots name only the modules that changed.
    for (const [id, source] of Object.entries(modules).slice(0, edits))
      graph.compile(
        input({ ...linked, edit: true }, { [id]: lengthen(source, 0.5) }),
      )

    return
  }

  const failed = new Set(
    failure.error.diagnostics?.map((diagnostic) => diagnostic.source),
  )
  const rest = Object.entries(modules).filter(([id]) => !failed.has(id))

  if (rest.length === Object.keys(modules).length)
    throw new Error(`Training failed: ${JSON.stringify(failure.error)}`)

  link(options, Object.fromEntries(rest), edits)
}

/** Adds to a module's pixel lengths, so its rules differ from the original's. */
function lengthen(source: string, amount: number) {
  return source.replace(
    /\b(\d+)px\b/g,
    (_, length: string) => `${Number(length) + amount}px`,
  )
}

/** Writes sources after a NUL, each named `1` in the options, as hosts pass graphs. */
function input(options: object, sources: Readonly<Record<string, string>>) {
  const names = Object.fromEntries(Object.keys(sources).map((id) => [id, 1]))

  return `${JSON.stringify({ ...options, modules: names })}\0${Object.values(sources).join('\0')}`
}

/** Finds the corpus module of a relative import. Other imports are external. */
function resolve(importer: string, specifier: string) {
  if (!specifier.startsWith('.')) return null

  const path = Path.posix.join(Path.posix.dirname(importer), specifier)
  const base = path.replace(/\.js$/, '')

  return (
    [path, `${base}.ts`, `${base}.tsx`, `${path}/index.ts`].find((id) =>
      Object.hasOwn(modules, id),
    ) ?? null
  )
}

console.log(`Trained the addon on ${Object.keys(modules).length} modules.`)
