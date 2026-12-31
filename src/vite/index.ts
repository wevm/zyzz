/**
 * Connects static Zyzz source compilation to Vite resolution and CSS delivery.
 * @module
 */
import * as Namespaces from '../compiler/internal/Namespaces.js'
import * as AtRules from '../compiler/internal/AtRules.js'
import * as Catalogs from '../compiler/internal/Catalogs.js'
import { ExtractError } from '../compiler/internal/ExtractError.js'
import * as Results from '../compiler/internal/Results.js'
import * as Rules from '../compiler/internal/Rules.js'
import * as Contracts from '../node/internal/Contracts.js'
import * as Mapping from '@jridgewell/gen-mapping'
import * as Lightning from 'lightningcss'
import * as Crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import * as Reset from '../node/Reset.js'
import * as Vlq from '../internal/Vlq.js'
import { createRequire, isBuiltin } from 'node:module'
import * as Snapshot from '../node/internal/Snapshot.js'
import * as Scan from '../compiler/internal/Scan.js'
import type {
  DevEnvironment,
  Environment,
  EnvironmentModuleNode,
  Plugin,
  Rollup,
  UserConfig,
  ViteDevServer,
} from 'vite'
import * as Graph from '../compiler/Graph.js'
import * as ClassName from '../web/internal/ClassName.js'
import * as ThemeRules from '../web/internal/Themes.js'

/**
 * Compiles physical project source without executing authoring code.
 * Vite owns resolution, transpilation, CSS processing, watching, and HMR.
 * @returns A Vite 8 plugin with isolated state for each environment.
 */
export function zyzz(options: zyzz.Options = {}): Plugin {
  const native = options.native
    ? Object.freeze({
        ...options.native,
        fonts:
          options.native.fonts && Object.freeze({ ...options.native.fonts }),
        vars: options.native.vars && Object.freeze({ ...options.native.vars }),
        units:
          options.native.units && Object.freeze({ ...options.native.units }),
      })
    : undefined
  if (native && options.reset)
    throw new Error('The CSS reset is only supported by web builds.')
  if (native && options.compiler === false)
    throw new Error('Native builds require source compilation.')

  const snapshots = new WeakMap<
    Environment,
    ReturnType<typeof Snapshot.create>
  >()
  const states = new WeakMap<Environment, Map<string, Entry>>()
  const anchors = new WeakMap<Environment, Map<string, Entry>>()
  const removed = new WeakMap<Environment, Set<string>>()
  const reads = new WeakMap<Environment, Map<string, string>>()
  const lookups = new WeakMap<Environment, Lookups>()
  const compilers = new WeakMap<Environment, Graph.create.ReturnType>()
  const projects = new WeakMap<Environment, Project>()
  // The shared stylesheet each environment last loaded, which an edit compares against.
  const servedShared = new WeakMap<Environment, string>()
  // Watcher events advance an environment's generation, which scopes memoized whole-project work.
  const generations = new WeakMap<Environment, number>()
  // Modules whose last compile failed. A created file can satisfy one of their imports.
  const failures = new WeakMap<Environment, Set<string>>()
  let devServer: ViteDevServer | undefined
  const watching = new Set<string>()
  // Chokidar matches its ignore patterns on every add, and each compile watches its whole closure.
  const watched = new Set<string>()
  // Each compile reads the catalogs of every contract it saw, which rarely changes text.
  const catalogReads = new Map<string, readonly Catalogs.Catalog[]>()
  const dependencyChains = new Map<string, readonly (readonly unknown[])[]>()
  const edgeMemos = new WeakMap<
    Environment,
    { files: Map<string, Edges>; key: string }
  >()
  // A development entry's last output, reused until a watcher event or a recompile of its module.
  const outputs = new WeakMap<
    Entry,
    {
      allSources: boolean
      code: string | undefined
      generation: number
      output: Awaited<ReturnType<typeof compileEntry>>
      result: Graph.compile.ReturnType
    }
  >()
  const packages = Contracts.create()

  function compiler(environment: Environment) {
    let value = compilers.get(environment)
    if (!value) {
      value = Graph.create()
      compilers.set(environment, value)
    }
    return value
  }

  /**
   * Watches a compile input from a hook. Vite checks the filesystem each time a file outside its
   * root is watched, and every compile reads the same package files, so development watches
   * each of those once. A single build watches nothing.
   */
  function watcher(context: {
    addWatchFile: (id: string) => void
    meta: { watchMode: boolean }
  }) {
    return (file: string) => {
      if (!context.meta.watchMode) return

      if (devServer && !file.startsWith(`${devServer.config.root}/`)) {
        if (watching.has(file)) return

        watching.add(file)
      }

      context.addWatchFile(file)
    }
  }

  /**
   * The packed stylesheet dependency chains of a library contract. Every compile reads each
   * contract it reaches, and design system contracts are large, so each text parses once.
   */
  function stylesheetDependencies(id: string, contract: string) {
    let value = dependencyChains.get(contract)
    if (value) return value

    const metadata = (() => {
      try {
        return JSON.parse(contract)
      } catch (error) {
        Graph.compile({ modules: {}, contracts: { [id]: contract } })
        throw error
      }
    })()

    value = Array.isArray(metadata?.stylesheets)
      ? (metadata.stylesheets as readonly { dependency?: unknown }[])
          .map((section) => section?.dependency)
          .filter((dependency): dependency is readonly unknown[] =>
            Array.isArray(dependency),
          )
      : []
    // Rebuilt libraries leave their earlier texts behind, so the cache stays bounded.
    if (dependencyChains.size > 256) dependencyChains.clear()
    dependencyChains.set(contract, value)
    return value
  }

  /**
   * Each module's import edges in an environment, shared by every entry compile that walks the
   * module. Added and removed files and dependency optimization change resolutions, so either
   * starts over.
   */
  function importEdges(environment: Environment) {
    const metadata =
      environment.mode === 'dev'
        ? (environment as DevEnvironment).depsOptimizer?.metadata
        : undefined
    const key = `${metadata?.browserHash}:${Object.keys(metadata?.discovered ?? {}).length}`
    let value = edgeMemos.get(environment)

    if (value?.key !== key) {
      value = { files: new Map(), key }
      edgeMemos.set(environment, value)
    }

    return value.files
  }

  /** Adds a compile input to the development watcher once. */
  function watch(server: ViteDevServer, file: string) {
    if (watched.has(file)) return

    watched.add(file)
    server.watcher.add(file)
  }

  function read(contract: string) {
    let value = catalogReads.get(contract)

    if (!value) {
      if (catalogReads.size > 256) catalogReads.clear()

      value = Catalogs.read(contract)
      catalogReads.set(contract, value)
    }

    return value
  }

  function project(environment: Environment) {
    let value = projects.get(environment)
    if (!value) {
      value = {
        compiled: new Map(),
        compiler: Graph.create(),
        contracts: Object.create(null),
        contributed: undefined,
        fallback: Graph.create(),
        imports: Object.create(null),
        modules: Object.create(null),
        outcome: undefined,
        pending: undefined,
        stale: false,
      }
      projects.set(environment, value)
    }
    return value
  }

  /**
   * Adds a walk's modules to an environment's graph, which compiles again when any changed. In a
   * build, `own` names the transformed module, the only one whose text the walk may replace. An
   * importer can finish reading a module from disk after earlier plugins rewrote it.
   */
  function merge(
    value: Project,
    input: Pick<Graph.compile.Options, 'contracts' | 'imports' | 'modules'>,
    own?: string,
  ) {
    const held = (module: string) =>
      own !== undefined &&
      module !== own &&
      Object.hasOwn(value.modules, module)

    for (const [module, record] of Object.entries(input.imports ?? {})) {
      // A walk resolves only the packed dependencies it reached, so a contract's records add up.
      const resolutions = Object.hasOwn(input.modules, module)
        ? record
        : { ...value.imports[module], ...record }

      if (!held(module) && !same(value.imports[module], resolutions)) {
        // An earlier plugin can drop an import that the text on disk authored, which still scopes
        // documents, so the links keep those of every version a build merged.
        const targets = new Set(
          Object.hasOwn(value.imports, module) ? links.get(module) : undefined,
        )

        for (const target of Object.values(resolutions))
          if (target !== null) targets.add(target)

        links.set(module, targets)
        value.imports[module] = resolutions
        value.stale = true
      }
    }

    for (const [module, source] of Object.entries(input.modules))
      if (!held(module) && value.modules[module] !== source) {
        value.modules[module] = source
        value.stale = true
      }

    for (const [module, contract] of Object.entries(input.contracts ?? {}))
      if (value.contracts[module] !== contract) {
        value.contracts[module] = contract
        value.stale = true
      }
  }

  /**
   * Compiles every module a transform reaches in one graph per environment, so modules compile
   * once per change instead of once per importer. A module's output depends only on its own import
   * closure, so the merged graph returns the output a closure compile would. Transforms that merge
   * changes in one event loop turn share one compile. While some other module fails, the requested
   * closure compiles alone and reports only its own errors, as before.
   */
  async function compileProject(
    environment: Environment,
    input: Graph.compile.Options,
    id: string,
  ) {
    const value = project(environment)

    merge(value, input, environment.mode === 'dev' ? undefined : id)

    if (value.stale || value.outcome === undefined)
      await (value.pending ??= new Promise<void>((resolve) =>
        setImmediate(() => {
          value.pending = undefined
          value.stale = false
          value.outcome = (() => {
            try {
              return {
                result: value.compiler.compile({
                  ...input,
                  contracts: value.contracts,
                  imports: value.imports,
                  modules: value.modules,
                }),
              }
            } catch (error) {
              return { error }
            }
          })()
          resolve()
        }),
      ))

    const outcome = value.outcome!

    if ('result' in outcome && Object.hasOwn(outcome.result.modules, id))
      return outcome.result

    if (environment.mode === 'dev') return value.fallback.compile(input)

    // A build's walk stops at merged modules, so the graph supplies the rest of the closure.
    const closure = new Set([
      id,
      ...[...(contributionFiles.get(environment) ?? [])].map(sourceId),
    ])

    for (const module of closure)
      for (const target of Object.values(value.imports[module] ?? {}))
        if (target !== null) closure.add(target)

    const pick = <value>(record: Readonly<Record<string, value>>) =>
      Object.fromEntries(
        Object.entries(record).filter(([module]) => closure.has(module)),
      )

    return value.fallback.compile({
      ...input,
      contracts: pick(value.contracts),
      imports: pick(value.imports),
      modules: pick(value.modules),
    })
  }

  /**
   * The output a build's merged graph holds for a module that an importer's closure or its own
   * transform merged with the text Vite transformed. Its whole closure merged with it, so
   * neither its transform nor its stylesheet needs another walk.
   */
  function settled(entry: Entry): Compiled | undefined {
    if (entry.environment.mode === 'dev') return undefined

    const value = projects.get(entry.environment)
    const id = sourceId(entry.file)

    if (
      !value?.outcome ||
      value.stale ||
      !('result' in value.outcome) ||
      value.modules[id] !== entry.source
    )
      return undefined

    const output = value.outcome.result.modules[id]

    return output && { imports: value.imports, output }
  }

  /**
   * The rules of a build's modules, each module after the modules it imports, so an override
   * follows what it overrides. Chunks list their modules in execution order.
   */
  function rules(
    environment: Environment,
    chunks: Readonly<Record<string, Rollup.RenderedChunk>>,
  ) {
    const { compiled, imports } = project(environment)
    const bundled = new Set<string>()
    const order = new Set<string>()
    const rendered = new Set<string>()
    const visited = new Set<string>()

    function visit(id: string) {
      if (visited.has(id)) return

      visited.add(id)

      for (const target of Object.values(imports[id] ?? {}))
        if (target !== null) visit(target)

      if (compiled.has(id)) order.add(id)
    }

    function render(name: string) {
      const chunk = chunks[name]
      if (!chunk || rendered.has(name)) return

      rendered.add(name)

      for (const imported of chunk.imports) render(imported)

      for (const module of chunk.moduleIds) {
        const id = sourceId(normalize(module))

        bundled.add(id)
        visit(id)
      }
    }

    for (const name of Object.keys(chunks)) render(name)

    // Tree-shaking drops a module without side effects once its importers hold its class names,
    // so its rules follow the names that bundled code mentions.
    let named: Set<string> | undefined

    function mentions(rule: string) {
      // Conditions around the rule can name authored classes, as in `@supports selector(.a)`.
      const name = /^(?:@[^{]*\{)*(?:[\w-]+\|\*)?\.([\w-]+)/.exec(rule)?.[1]
      if (name === undefined) return true

      named ??= new Set(
        [...bundled].flatMap(
          (id) => compiled.get(id)?.code.match(/[\w-]+/g) ?? [],
        ),
      )
      return named.has(name)
    }

    return Rules.sheet(
      [...order].flatMap((id) => {
        const lines = compiled.get(id)!.css.split('\n')

        return bundled.has(id) ? lines : lines.filter(mentions)
      }),
    )
  }

  /** Whether a build or server reads source maps. As in Vite's own plugins, other builds skip them. */
  function mapped(environment: Environment) {
    return environment.mode !== 'build' || !!environment.config.build.sourcemap
  }

  /** Copies a map for Vite, naming its sources by their files instead of portable identities. */
  function physical(map: Mapping.EncodedSourceMap) {
    return {
      file: map.file,
      mappings: map.mappings,
      names: [...map.names],
      sources: map.sources.map((source) =>
        source === null ? null : (sourceFile(source) ?? source),
      ),
      sourcesContent: map.sourcesContent && [...map.sourcesContent],
      version: map.version,
    }
  }

  /**
   * Merges a build's contribution sources and their closures into its graph once. Every graph of
   * a build holds them, and each module compile waits for them before it merges its own closure.
   */
  function contribute(environment: Environment, host: Host) {
    const value = project(environment)

    return (value.contributed ??= (async () => {
      const sources = await discover(environment, host)
      const walked = walk(environment, host)
      const files = [...sources].filter(([file]) =>
        contributionFiles.get(environment)?.has(file),
      )

      // The walk below visits sources in order, so their lookups start together first.
      for (const [file, source] of files)
        walked.prefetch(
          file,
          snapshot(environment).scan({ moduleId: sourceId(file), source }),
        )

      for (const [file, source] of files)
        await walked.visit(
          file,
          entries(environment).get(file)?.source ?? source,
        )

      await walked.dependencies()
      merge(value, walked)
    })())
  }

  const discoveries = new WeakMap<Environment, Promise<Map<string, string>>>()
  // Sources compiled in every graph: stylesheet contributions, and in builds, selector
  // interpolations of style definitions.
  const contributionFiles = new WeakMap<Environment, Set<string>>()
  const assets = new Map<string, string>()
  const catalogs = new Map<string, Catalogs.Catalog>()
  const edges = new Map<string, ReadonlySet<string>>()
  // The modules and contracts each merged module imports, which scope built documents.
  const links = new Map<string, ReadonlySet<string>>()
  const initializers = new WeakMap<Environment, Entry>()
  const sourceEntrypoints = new Set<string>()
  const identities = new Map<string, string>()
  const exclusions = new Map<string, boolean>()
  // Every compile checks each import against the source directories.
  const roots = new Map<string, string | undefined>()
  const nestedPackages = new Map<string, boolean>()
  // Directories whose files discovery reads.
  const walks = new Map<string, boolean>()
  let directories: readonly string[]
  // The directories discovery walks, and the include patterns that narrow it.
  let scopes: readonly string[]
  let scoped: ((id: unknown) => boolean) | undefined
  let filter: (id: unknown) => boolean
  let optimizeRuntime = false
  let root: string

  function snapshot(environment: Environment) {
    let value = snapshots.get(environment)
    if (!value) {
      value = Snapshot.create()
      snapshots.set(environment, value)
    }
    return value
  }

  /**
   * Compiles that edits anchored at modules Vite never transformed. Each keeps the closure it
   * watches, so a later edit to a file only that closure reads, such as a package the module
   * begins to import, finds a compile to rerun.
   */
  function anchored(environment: Environment) {
    let value = anchors.get(environment)

    if (!value) {
      value = new Map()
      anchors.set(environment, value)
    }

    return value
  }

  /** Module text by file, which a build and the compiles between two watcher events read once. */
  function texts(environment: Environment) {
    let value = reads.get(environment)

    if (!value) {
      value = new Map()
      reads.set(environment, value)
    }

    return value
  }

  function entries(environment: Environment) {
    let state = states.get(environment)

    if (!state) {
      state = new Map()
      states.set(environment, state)
    }

    return state
  }

  function sourceId(file: string) {
    let id = identities.get(file)
    if (!id) {
      const directory = sourceRoot(file) ?? root
      const namespace =
        directory === root
          ? 'app'
          : `include-${directories.indexOf(directory) - 1}`
      id = `${namespace}/${Path.relative(directory, file).split(Path.sep).join('/')}`
      identities.set(file, id)
    }
    return id
  }

  // Included directories have portable namespaces rather than traversal IDs.
  function sourceFile(id: string) {
    const offset = id.indexOf('/')
    const namespace = id.slice(0, offset)
    const directory = (() => {
      if (namespace === 'app') return root
      if (/^include-\d+$/.test(namespace))
        return directories[Number(namespace.slice(8)) + 1]
      return undefined
    })()

    return directory === undefined
      ? undefined
      : Path.join(directory, id.slice(offset + 1))
  }

  function resource(id: string) {
    if (!id.includes('?')) return false

    const query = id.split('?')[1]?.split('#')[0]

    return (
      query !== undefined &&
      [...new URLSearchParams(query).keys()].some(
        // TanStack splits fresh physical source after pre-transforms, not the
        // transformed route. Compile these requests under the same source identity.
        (key) => !['import', 't', 'tsr-split', 'v'].includes(key),
      )
    )
  }

  function normalize(id: string) {
    return resource(id) ? id : id.split('?')[0]!
  }

  function eligible(id: string) {
    if (sourceEntrypoints.has(normalize(id))) return true
    // Ids carrying foreign queries are Vite resources such as inline-module proxies, not source.
    if (resource(id)) return false

    return (
      Path.isAbsolute(id) &&
      sourceRoot(id) !== undefined &&
      /\.[cm]?[jt]sx?$/.test(id) &&
      !/\.(?:d|test|test-d|bench|bench-d)\.[cm]?[jt]sx?$/.test(id) &&
      !excluded(id)
    )
  }

  /** Matches excluded files inside source directories. Package files never match, so packed contracts stay readable. */
  function excluded(id: string) {
    const file = id.split(/[?#]/)[0]!
    let value = exclusions.get(file)

    // Vite's filter recompiles each glob per call, and every compile checks each import.
    if (value === undefined) {
      value =
        Path.isAbsolute(file) && sourceRoot(file) !== undefined && !filter(file)
      exclusions.set(file, value)
    }

    return value
  }

  function sourceRoot(file: string) {
    // A file belongs to the source directory that holds its own directory.
    const parent = Path.dirname(file)
    if (roots.has(parent)) return roots.get(parent)

    const root = directories.find((directory) => contains(directory, parent))

    roots.set(parent, root)
    return root
  }

  function discover(environment: Environment, host: Host) {
    let pending = discoveries.get(environment)

    if (!pending) {
      pending = (async () => {
        const sources = new Map<string, string>()
        const eagerFiles = new Set<string>()
        const visited = new Set<string>()
        const files: string[] = []

        contributionFiles.set(environment, eagerFiles)

        // Discovery runs while the server transforms its first requests, so sibling directories
        // and file reads overlap. Files keep the walk's order, which orders the stylesheet's
        // contributions.
        async function collect(directory: string): Promise<readonly string[]> {
          if (visited.has(directory)) return []
          visited.add(directory)

          const items = await Fs.readdir(directory, { withFileTypes: true })
          const found = await Promise.all(
            items.map((item) => {
              if (skipped(item.name)) return []

              const file = Path.join(directory, item.name)

              if (item.isDirectory()) return nested(file) ? [] : collect(file)
              if (!item.isFile() || !eager(file, environment)) return []

              host.watch(file)
              return [file]
            }),
          )

          return found.flat()
        }

        for (const directory of scopes)
          files.push(...(await collect(directory)))

        if (environment.mode === 'build') {
          const cached = texts(environment)

          // A build waits for every source, and blocking reads take a fraction of the time.
          for (const file of files) {
            const source = readFileSync(file, 'utf8')

            sources.set(file, source)
            if (!cached.has(file)) cached.set(file, source)
          }
        }
        // Reads stay in batches under low descriptor limits.
        else
          for (let start = 0; start < files.length; start += 64) {
            const batch = files.slice(start, start + 64)
            const read = await Promise.all(
              batch.map((file) => Fs.readFile(file, 'utf8')),
            )

            for (const [index, file] of batch.entries())
              sources.set(file, read[index]!)
          }

        snapshot(environment).scanAll(
          Object.fromEntries(
            [...sources].map(([file, source]) => [sourceId(file), source]),
          ),
        )

        for (const [file, source] of sources)
          if (joins(environment, file, source)) eagerFiles.add(file)

        return sources
      })()
      discoveries.set(environment, pending)
    }

    return pending
  }

  /**
   * Whether a directory below a source directory holds its own `package.json`. A nested package,
   * such as a workspace example, is a separate project with its own build, so discovery skips it.
   * Its sources still compile when the application imports them. With `include`, the patterns
   * alone decide.
   */
  function nested(directory: string) {
    let value = nestedPackages.get(directory)

    if (value === undefined) {
      value =
        scoped === undefined &&
        !scopes.includes(directory) &&
        !directories.includes(directory) &&
        existsSync(Path.join(directory, 'package.json'))
      nestedPackages.set(directory, value)
    }

    return value
  }

  /** Whether discovery reads a file. Watcher events also reach files that it never walked. */
  function eager(file: string, environment: Environment) {
    return (
      discovers(Path.dirname(file)) &&
      (!scoped || scoped(file)) &&
      eligible(file) &&
      file !== environment.config.configFile &&
      !environment.config.configFileDependencies.includes(file) &&
      // Server entrypoints must not contribute to the client stylesheet scan.
      !(
        environment.config.consumer === 'client' &&
        /\.server\.[cm]?[jt]sx?$/.test(file)
      )
    )
  }

  /**
   * Whether discovery reads a directory's files: one inside its scopes, outside nested packages
   * and tests.
   */
  function discovers(directory: string) {
    let value = walks.get(directory)

    if (value === undefined) {
      value = (() => {
        if (!scopes.some((scope) => contains(scope, directory))) return false

        const source = directories.find((item) => contains(item, directory))
        if (source === undefined) return false

        for (
          let parent = directory;
          parent !== source;
          parent = Path.dirname(parent)
        )
          if (nested(parent)) return false

        return !Path.relative(source, directory)
          .split(Path.sep)
          .some((part) =>
            ['test', 'tests', '__tests__', 'fixtures', '__fixtures__'].includes(
              part,
            ),
          )
      })()
      walks.set(directory, value)
    }

    return value
  }

  /**
   * Whether a discovered source joins every graph: one that may contribute shared rules, and in
   * builds, one that may interpolate a style definition into a selector key, so each graph sees
   * every selector that names a definition.
   */
  function joins(environment: Environment, file: string, source: string) {
    const scan = snapshot(environment).scan({
      moduleId: sourceId(file),
      source,
    })

    return (
      scan.contributes || (environment.mode === 'build' && scan.interpolates)
    )
  }

  async function updateDiscovery(
    environment: Environment,
    file: string,
    event: string,
  ) {
    reads.delete(environment)
    generations.set(environment, (generations.get(environment) ?? 0) + 1)

    const changed = entries(environment).get(file)

    if (changed) changed.source = undefined

    // An edit keeps every resolution. Adding or removing a file can change where a
    // specifier resolves, and a contract derives again only when a file it read changes.
    // Editors save through temporary files, which no specifier resolves to.
    const resolvable =
      event !== 'update' &&
      /\.(?:[cm]?[jt]sx?|json|css|svelte|vue)$|(?:^|[/\\])package\.json$/.test(
        file,
      )
    const cache = lookups.get(environment)

    // Import edges derive from resolutions and module text, which each memo compares.
    if (resolvable) edgeMemos.delete(environment)

    // A manifest added or removed moves a nested-package boundary for later watcher events.
    // Sources discovery already collected keep their status until the server restarts.
    if (event !== 'update' && Path.basename(file) === 'package.json') {
      nestedPackages.clear()
      walks.clear()
    }

    if (cache) {
      if (resolvable) cache.resolutions.clear()

      for (const [key, files] of cache.read)
        if (files.has(file)) {
          cache.contracts.delete(key)
          cache.read.delete(key)
        }
    }

    if (event === 'delete') {
      const value = projects.get(environment)
      const id = sourceId(file)

      if (value && Object.hasOwn(value.modules, id)) {
        delete value.modules[id]
        delete value.imports[id]
        value.outcome = undefined
      }
    }

    if (event === 'delete') {
      if (entries(environment).has(file)) {
        let files = removed.get(environment)
        if (!files) {
          files = new Set()
          removed.set(environment, files)
        }
        files.add(file)
      }
      entries(environment).delete(file)
      anchors.get(environment)?.delete(file)
      failures.get(environment)?.delete(file)
      snapshot(environment).delete(file, sourceId(file))
      identities.delete(file)
    }

    const pending = discoveries.get(environment)
    if (!pending || !eager(file, environment)) return

    const sources = await pending

    if (event === 'delete') sources.delete(file)
    else {
      const source = await Fs.readFile(file, 'utf8')

      sources.set(file, source)

      if (joins(environment, file, source))
        contributionFiles.get(environment)?.add(file)
      else contributionFiles.get(environment)?.delete(file)
    }
  }

  async function compile(
    entry: Entry,
    host: Host,
    code?: string,
    allSources = false,
    everything = false,
  ) {
    const generation = generations.get(entry.environment) ?? 0
    const memo = outputs.get(entry)
    const current = projects.get(entry.environment)?.outcome

    // Without a watcher event the closure is unchanged, so a stylesheet load after its
    // transform reuses the output while the merged graph keeps the module's compiled output.
    // Merging other modules leaves it, unless one is code the module's own compile had read
    // from disk. The shared stylesheet reads every module merged so far, so it waits for an
    // unchanged graph.
    if (
      memo &&
      !everything &&
      memo.allSources === allSources &&
      memo.generation === generation &&
      (code === undefined || code === memo.code) &&
      current &&
      'result' in current &&
      (allSources
        ? current.result === memo.result
        : current.result.modules[sourceId(entry.file)] ===
          memo.result.modules[sourceId(entry.file)])
    ) {
      for (const file of entry.files) host.watch(file)
      return memo.output
    }

    let failed = failures.get(entry.environment)
    if (!failed) {
      failed = new Set()
      failures.set(entry.environment, failed)
    }

    const output = await compileEntry(
      entry,
      host,
      code,
      allSources,
      everything,
    ).catch((error: unknown) => {
      failed.add(entry.file)
      throw error
    })

    failed.delete(entry.file)

    const outcome = projects.get(entry.environment)?.outcome

    // A concurrent compile can replace the merged result while this one renders, so only an
    // output of the current result is kept.
    if (
      entry.environment.mode === 'dev' &&
      !everything &&
      outcome &&
      'result' in outcome &&
      outcome.result.modules === output.modules &&
      generation === (generations.get(entry.environment) ?? 0)
    )
      outputs.set(entry, {
        allSources,
        code,
        generation,
        output,
        result: outcome.result,
      })

    return output
  }

  /**
   * Reads modules with their import closures into one compile input. Within a build's merged graph
   * a walk stops at the modules the graph already holds, whose closures merged with them.
   */
  function walk(
    environment: Environment,
    host: Host,
    everything = false,
    merged?: Project,
  ) {
    // Every compile visits the discovered project, so modules share lookups. Watcher events
    // drop the resolutions and contracts a change can affect. Full-project compiles look up
    // afresh, since a document must not trail the watcher.
    const cache = (() => {
      const fresh: Lookups = {
        contracts: new Map(),
        read: new Map(),
        resolutions: new Map(),
      }
      if (everything) return fresh

      let value = lookups.get(environment)
      if (!value) {
        value = fresh
        lookups.set(environment, value)
      }
      return value
    })()

    // Full-project compiles walk afresh, as they look up afresh.
    const memos = everything ? undefined : importEdges(environment)

    /** Starts a lookup, or joins the one that modules of this environment share. */
    function lookup(source: string, importer: string) {
      const key = `${importer}\0${source}`
      let pending = cache.resolutions.get(key)

      if (!pending) {
        pending = host.resolve(source, importer)
        cache.resolutions.set(key, pending)
        pending.catch(() => cache.resolutions.delete(key))
      }

      return pending
    }

    async function resolve(source: string, importer: string) {
      if (isBuiltin(source)) return { id: source, external: true }

      const resolved = await lookup(source, importer)
      if (!resolved) return resolved

      if (environment.mode === 'dev') {
        const source = optimized().get(resolved.id.split('?')[0]!)
        if (source) return { ...resolved, id: source }
      }

      const id = normalize(resolved.id)

      return id === resolved.id ? resolved : { ...resolved, id }
    }

    /**
     * Starts the lookups of a module's static imports, which an ordered walk then settles. A
     * lookup that fails leaves no cached result, so the walk reports it.
     */
    function prefetch(file: string, scan: Scan.Module) {
      for (const [specifier] of scan.imports)
        if (
          specifier !== 'zyzz' &&
          !specifier.startsWith('zyzz/') &&
          !isBuiltin(specifier)
        )
          lookup(specifier, file)
    }

    // Optimized dependency sources by bundled file, indexed once per compile rather than
    // searched for every resolution.
    let indexed: Map<string, string> | undefined

    function optimized() {
      if (indexed) return indexed

      indexed = new Map()

      const metadata =
        environment.mode === 'dev'
          ? environment.depsOptimizer?.metadata
          : undefined

      // Discovered entries replace optimized ones of the same name, and the first entry
      // bundling a file wins, as a search of the merged record finds it.
      for (const item of Object.values({
        ...metadata?.optimized,
        ...metadata?.discovered,
      }))
        if (!indexed.has(item.file)) indexed.set(item.file, item.src ?? '')

      return indexed
    }

    const imports: Record<
      string,
      Record<string, string | null>
    > = Object.create(null)
    const contracts: Record<string, string> = Object.create(null)
    const lazy: Record<string, ReadonlySet<string>> = Object.create(null)
    const modules: Record<string, string> = Object.create(null)
    const files = new Set<string>()

    // A package contract derives from the files it reads and the resolutions
    // above. A cached contract still makes this compile watch those files.
    async function readContract(file: string, required = false) {
      const key = `${required}\0${file}`
      let pending = cache.contracts.get(key)
      if (!pending) {
        const read = new Set<string>()

        pending = packages
          .read(file, {
            read: async (path) => {
              const source = await snapshot(environment).read(path)
              read.add(path)
              return source
            },
            required,
            resolve: async (specifier, importer) =>
              (await resolve(specifier, importer))?.id.split(/[?#]/)[0],
          })
          .then((contract) => {
            cache.read.set(key, read)
            return { contract, files: read }
          })
        cache.contracts.set(key, pending)
        pending.catch(() => cache.contracts.delete(key))
      }

      const derived = await pending

      for (const path of derived.files) {
        if (files.has(path)) continue

        files.add(path)
        host.watch(path)
      }

      return derived.contract
    }

    async function visit(file: string, source?: string) {
      if (files.has(file)) return

      files.add(file)
      host.watch(file)

      const id = sourceId(file)
      const cached = texts(environment)
      // Earlier plugins can rewrite a module before this one sees it, as router plugins drop
      // server routes from client route trees. Its importers read the code Vite transformed, so
      // every graph in the environment holds one version of each module.
      // Full-project compilation must not reuse reads from concurrent module transforms.
      const text =
        source ??
        (everything ? undefined : entries(environment).get(file)?.source) ??
        (everything ? undefined : cached.get(file)) ??
        (await snapshot(environment).read(file))
      if (!everything) cached.set(file, text)
      if (merged?.modules[id] === text) return

      modules[id] = text

      const memo = memos?.get(file)

      // Replaying the edges keeps the order in which modules and contracts join the compile.
      if (memo?.text === text) {
        imports[id] = { ...memo.resolutions }

        for (const step of memo.steps) {
          if (typeof step === 'string') {
            await visit(step)
            continue
          }

          const contract = await readContract(step.physical)
          if (contract !== undefined) contracts[step.id] = contract
        }

        lazy[id] = memo.lazy
        return
      }

      const resolutions: Record<string, string | null> = Object.create(null)
      const steps: Edges['steps'][number][] = []

      imports[id] = resolutions

      const scan = snapshot(environment).scan({ moduleId: id, source: text })

      prefetch(file, scan)

      for (const [specifier, start, end] of scan.imports) {
        // Zyzz authoring and runtime entrypoints are handled by the static transform.
        if (
          specifier === 'zyzz' ||
          (specifier.startsWith('zyzz/') && specifier !== 'zyzz/default')
        ) {
          resolutions[specifier] = null
          continue
        }

        const resolved = await resolve(specifier, file)
        if (!resolved) {
          // Framework transforms can remove server-only protocols from client code.
          // Resolve first so aliases and plugins can still supply analyzable source.
          if (
            !Path.isAbsolute(specifier) &&
            /^[a-z][a-z\d+.-]*:/i.test(specifier)
          ) {
            resolutions[specifier] = null
            continue
          }

          throw new ExtractError([
            {
              code: 'unsupported_syntax',
              end,
              message: `Unable to resolve ${JSON.stringify(specifier)}`,
              source: file,
              start,
            },
          ])
        }

        if (resource(specifier) || resource(resolved.id)) {
          resolutions[specifier] = null
          continue
        }

        if (
          specifier === 'zyzz/default' &&
          /[/\\]src[/\\]default\.[cm]?ts$/.test(resolved.id)
        ) {
          sourceEntrypoints.add(normalize(resolved.id))
          resolutions[specifier] = sourceId(resolved.id)
          steps.push(resolved.id)
          await visit(resolved.id)
          continue
        }

        // An excluded source stays a runtime import instead of deriving a package contract.
        if (excluded(resolved.id)) {
          resolutions[specifier] = null
          continue
        }

        if (resolved.external || !eligible(resolved.id)) {
          const physical = resolved.id.split('?')[0]!.split('#')[0]!
          const readable =
            Path.isAbsolute(physical) && /\.[cm]?[jt]sx?$/.test(physical)

          if (readable) steps.push({ id: resolved.id, physical })

          const contract = readable ? await readContract(physical) : undefined

          if (contract !== undefined) {
            contracts[resolved.id] = contract
            resolutions[specifier] = resolved.id
            continue
          }

          resolutions[specifier] = null
          continue
        }

        resolutions[specifier] = sourceId(resolved.id)
        steps.push(resolved.id)
        await visit(resolved.id)
      }

      // Lazy imports stay outside this compile but scope the documents that load them.
      const targets = new Set<string>()

      for (const specifier of scan.dynamic) {
        if (specifier === 'zyzz' || specifier.startsWith('zyzz/')) continue

        const resolved = await resolve(specifier, file)
        if (!resolved || resource(specifier) || resource(resolved.id)) continue

        targets.add(eligible(resolved.id) ? sourceId(resolved.id) : resolved.id)
      }

      lazy[id] = targets
      memos?.set(file, { lazy: targets, resolutions, steps, text })
    }

    const loaded = new Set<string>()

    async function expand(id: string): Promise<void> {
      if (loaded.has(id)) return

      loaded.add(id)

      for (const dependency of stylesheetDependencies(id, contracts[id]!)) {
        let owner = id

        for (const specifier of dependency) {
          if (
            typeof specifier !== 'string' ||
            !specifier ||
            specifier.includes('\0')
          )
            throw new Error('Invalid packed stylesheet dependency.')

          const target = await resolve(specifier, owner)
          if (!target || !Path.isAbsolute(target.id))
            throw new Error('Unable to resolve packed stylesheet dependency.')

          imports[owner] ??= Object.create(null)
          imports[owner]![specifier] = target.id

          contracts[target.id] ??= (await readContract(
            target.id.split(/[?#]/)[0]!,
            true,
          ))!

          await expand(target.id)
          owner = target.id
        }
      }
    }

    /** Reads the packed stylesheets that the contracts read so far depend on. */
    async function dependencies() {
      for (const id of Object.keys(contracts)) await expand(id)
    }

    return {
      contracts,
      dependencies,
      files,
      imports,
      lazy,
      modules,
      prefetch,
      readContract,
      resolve,
      visit,
    }
  }

  async function compileEntry(
    entry: Entry,
    host: Host,
    code?: string,
    allSources = false,
    everything = false,
  ) {
    // The merged graph keeps every module an earlier compile reached, and a module's output
    // depends only on its own closure, so a build compiles each module once instead of once per
    // importer. In development, contribution sources join through the shared stylesheet's
    // compile, so a module compile neither waits for discovery nor walks them. Builds merge them
    // before any module compiles, and compile the shared stylesheet from its own closure so it
    // does not depend on which modules merged first.
    const merged =
      !native &&
      !everything &&
      (entry.environment.mode === 'dev' || !allSources)
    const built =
      merged && entry.environment.mode !== 'dev'
        ? project(entry.environment)
        : undefined

    // Contributions merge first, so their text on disk never replaces code that earlier plugins
    // rewrote for this transform.
    if (built) await contribute(entry.environment, host)

    const {
      contracts,
      dependencies,
      files,
      imports,
      lazy,
      modules,
      prefetch,
      readContract,
      resolve,
      visit,
    } = walk(entry.environment, host, everything, built)

    await visit(entry.file, code)

    const sources =
      merged && !allSources
        ? new Map<string, string>()
        : await discover(entry.environment, host)

    // The walk below visits discovered sources in order, so their lookups start together first.
    for (const [file, source] of sources)
      if (allSources || contributionFiles.get(entry.environment)?.has(file))
        prefetch(
          file,
          snapshot(entry.environment).scan({
            moduleId: sourceId(file),
            source,
          }),
        )

    for (const [file, source] of sources) {
      if (files.has(file) && !allSources) continue

      const selected = contributionFiles.get(entry.environment)?.has(file)

      if (allSources) {
        const scan = snapshot(entry.environment).scan({
          moduleId: sourceId(file),
          source,
        })

        for (const specifier of [
          ...scan.imports.map((record) => record[0]),
          ...scan.dynamic,
        ]) {
          if (
            specifier === 'zyzz' ||
            (specifier.startsWith('zyzz/') && specifier !== 'zyzz/default')
          )
            continue

          const resolved = await resolve(specifier, file)
          if (
            !resolved ||
            (!resolved.external && eligible(resolved.id)) ||
            excluded(resolved.id)
          )
            continue

          if (resource(specifier) || resource(resolved.id)) continue

          const physical = resolved.id.split(/[?#]/)[0]!
          if (!Path.isAbsolute(physical) || !/\.[cm]?[jt]sx?$/.test(physical))
            continue

          const contract = await readContract(physical)
          if (contract === undefined) continue

          contracts[resolved.id] = contract

          // Discover the package contribution without compiling unrelated authoring
          // expressions in an otherwise unreachable source file.
          const discovery = `${sourceId(file)}.zyzz-discovery`

          modules[discovery] =
            (modules[discovery] ?? '') +
            `import ${JSON.stringify(specifier)};\n`
          ;(imports[discovery] ??= Object.create(null))[specifier] = resolved.id
        }
      }

      // A whole-project compile reads disk so the document never trails the watcher.
      if (everything) await visit(file)
      else if (selected) await visit(file, source)
    }

    await dependencies()

    // Static and lazy edges let a served document keep only the catalogs its scripts reach.
    const staged = new Map<string, ReadonlySet<string>>()

    for (const [id, resolutions] of Object.entries(imports))
      staged.set(
        id,
        new Set([
          ...Object.values(resolutions).filter(
            (target): target is string => target !== null,
          ),
          ...(lazy[id] ?? []),
        ]),
      )

    const input: Graph.compile.Options = {
      // A build's modules load as one stylesheet, and share equal rules in it.
      [ClassName.complete]:
        entry.environment.mode === 'build' ? 'sorted' : undefined,
      // Builds add every selector-interpolating source to each graph during discovery.
      [ClassName.references]: entry.environment.mode === 'build',
      [Results.lean]: true,
      [Results.unmapped]: !mapped(entry.environment),
      [ThemeRules.shared]: native ? undefined : 'all',
      compiler: options.compiler,
      reset: options.reset ? Reset.read() : undefined,
      native,
      contracts,
      development: entry.environment.mode !== 'build',
      imports,
      modules,
    }
    const result = await (async () => {
      if (merged)
        return compileProject(entry.environment, input, sourceId(entry.file))

      // The application's entry usually reaches every module, so its graph already holds the
      // stylesheet this closure would compile.
      const value =
        native || everything ? undefined : projects.get(entry.environment)

      return value?.outcome &&
        !value.stale &&
        'result' in value.outcome &&
        same(value.modules, modules) &&
        same(value.contracts, contracts) &&
        same(value.imports, imports, same)
        ? value.outcome.result
        : entry.compiler.compile(input)
    })()
    const output = result.modules[sourceId(entry.file)]!

    if (native) {
      entry.files = files

      return {
        imports,
        modules: result.modules,
        contractIds: Object.keys(result.contracts),
        configurations: new Map<string, Catalogs.Catalog>(),
        connections: staged,
        graphSharedCss: '',
        output,
        sharedCss: '',
        sharedCssMap: undefined,
      }
    }

    // The edges publish after the compile succeeds, so a broken edit keeps
    // scoping documents through the last good graph beside the kept catalogs.
    for (const [id, targets] of staged) edges.set(id, targets)

    // Packed dependencies contribute catalogs beside the modules compiled here. A build's walk
    // stops at merged modules, so its graph supplies the ones earlier walks read.
    const compiled = {
      ...(built?.contracts ?? contracts),
      ...result.contracts,
    }

    // A module owns its catalog keys; recompiling it replaces every
    // configuration it had, including a module that no longer emits a contract.
    for (const key of catalogs.keys()) {
      const id = key.split('\0')[0]!

      if (
        Object.hasOwn(built?.modules ?? modules, id) ||
        Object.hasOwn(compiled, id)
      )
        catalogs.delete(key)
    }

    const configurations = new Map<string, Catalogs.Catalog>()
    for (const [id, contract] of Object.entries(compiled))
      for (const configuration of read(contract)) {
        const key = `${id}\0${configuration.identity}`
        catalogs.set(key, configuration)
        configurations.set(key, configuration)
      }

    // The shared stylesheet renders for its own request only; transforms and module stylesheets
    // read module outputs.
    async function renderShared() {
      const owners = new Map<string, string>()

      for (const id of new Set(Object.values(result.sharedAssetOwners ?? {}))) {
        if (!Path.isAbsolute(id)) continue

        let directory = Path.dirname(id.split(/[?#]/)[0]!)

        for (;;) {
          try {
            await Fs.access(Path.join(directory, 'package.json'))
            owners.set(id, await Fs.realpath(directory))
            break
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }

          const parent = Path.dirname(directory)
          if (parent === directory)
            throw new Error('Packed assets require an owning package.json.')

          directory = parent
        }
      }

      const assetUrls = new Map<string, string>()

      for (const [key, target] of Object.entries(result.sharedAssets ?? {})) {
        const raw = target.split(/[?#]/)[0]!

        const identity = result.sharedAssetOwners?.[key]
        const path =
          sourceFile(decodeURIComponent(raw)) ??
          (Path.isAbsolute(raw) ? decodeURIComponent(raw) : undefined)
        if (!path) throw new Error('Asset path escapes the Vite graph.')

        const asset = await (async () => {
          try {
            return { file: await Fs.realpath(path), package: false }
          } catch (error) {
            if (
              (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
              !identity ||
              !sourceFile(identity)
            )
              throw error

            const importer = sourceFile(identity)!
            const specifier = Path.relative(Path.dirname(importer), path)
              .split(Path.sep)
              .join('/')
            if (specifier.startsWith('.') || Path.isAbsolute(specifier))
              throw error
            const resolved = await host.resolve(specifier, importer)
            if (!resolved || resolved.external) throw error
            return {
              file: await Fs.realpath(resolved.id.split('?')[0]!),
              package: true,
            }
          }
        })()
        const file = asset.file

        const owner =
          identity && sourceFile(identity)
            ? sourceRoot(sourceFile(identity)!)
            : identity
              ? owners.get(identity)
              : undefined

        const relative = owner ? Path.relative(owner, file) : '..'
        if (
          !asset.package &&
          (relative === '..' ||
            relative.startsWith(`..${Path.sep}`) ||
            Path.isAbsolute(relative))
        )
          throw new Error('Asset path escapes its owning package.')

        host.watch(file)
        files.add(file)

        let url: string

        if (asset.package || /[?#%]/.test(file)) {
          if (entry.environment.mode === 'build') {
            url = await host.asset(file)

            if (target.slice(raw.length))
              url += `$_${target.slice(raw.length)}__`
          } else {
            url = `/@zyzz/asset/${Crypto.hash('sha256', file)}/${encodeURIComponent(Path.basename(file))}`
            assets.set(url, file)
            url += target.slice(raw.length)
          }
        } else {
          // Vite reads `/@fs/` URLs with `decodeURI`, which keeps reserved escapes
          // such as `%40` in scoped package paths, so those characters stay raw.
          const pathname = encodeURI(file.replaceAll('\\', '/'))

          url = `/@fs/${pathname}${target.slice(raw.length)}`
        }

        assetUrls.set(target, url)
      }

      const shared = !Object.keys(result.sharedAssets ?? {}).length
        ? {
            code: new TextEncoder().encode(result.sharedCss ?? ''),
            map: new TextEncoder().encode(
              JSON.stringify(
                result.sharedCssMap ??
                  Mapping.toEncodedMap(new Mapping.GenMapping()),
              ),
            ),
          }
        : AtRules.transform({
            filename: 'zyzz.shared.css',
            code: new TextEncoder().encode(result.sharedCss ?? ''),
            sourceMap: true,
            inputSourceMap: JSON.stringify(
              result.sharedCssMap ??
                Mapping.toEncodedMap(new Mapping.GenMapping()),
            ),
            visitor: {
              Rule(rule) {
                if (rule.type !== 'import') return
                const target = result.sharedAssets?.[rule.value.url]
                if (target)
                  return AtRules.relocateImport(
                    rule.value,
                    assetUrls.get(target)!,
                  )
              },
              Url(url) {
                const target = result.sharedAssets?.[url.url]
                if (!target) return

                return { ...url, url: assetUrls.get(target)! }
              },
            },
          })

      return {
        css: new TextDecoder().decode(shared.code),
        map: physical(
          JSON.parse(
            new TextDecoder().decode(shared.map!),
          ) as Mapping.EncodedSourceMap,
        ),
      }
    }

    const sharedOutput = allSources
      ? await renderShared()
      : { css: '', map: undefined }

    entry.files = files

    return {
      imports,
      modules: result.modules,
      contractIds: Object.keys(compiled),
      configurations,
      connections: staged,
      // Edits compare the graph's stylesheet, which precedes asset relocation.
      graphSharedCss: result.sharedCss ?? '',
      output,
      sharedCss: sharedOutput.css,
      sharedCssMap: sharedOutput.map,
    }
  }

  /** Compiles every discovered source once so index.html can inline each configuration's script before modules load. */
  async function initializations(server: ViteDevServer) {
    const environment = server.environments.client
    reads.delete(environment)
    const host: Host = {
      asset: async (file) => file,
      resolve: resolver(environment),
      watch: (file) => watch(server, file),
    }
    const sources = await discover(environment, host)
    let entry = initializers.get(environment)

    // The seed only anchors the compile, which visits every discovered source.
    if (!entry || !sources.has(entry.file)) {
      const file = sources.keys().next().value
      if (file === undefined) return { catalogs: new Map(), edges: new Map() }

      // Whole-project compiles keep their own cache beside the transforms' merged graph.
      entry = {
        compiler: initializers.get(environment)?.compiler ?? Graph.create(),
        environment,
        file,
        files: new Set([file]),
      }
      initializers.set(environment, entry)
    }

    // A source error surfaces through that module's own transform and overlay.
    // The document keeps loading with the catalogs collected before the edit.
    const output = await compile(entry, host, undefined, true, true).catch(
      () => undefined,
    )

    // This compile saw the whole project, so contracts it no longer produces are gone.
    if (output)
      for (const key of catalogs.keys())
        if (!output.contractIds.some((id) => key.startsWith(`${id}\0`)))
          catalogs.delete(key)

    // Concurrent module transforms must not replace this request's compiled catalogs.
    return {
      catalogs: output?.configurations ?? new Map(catalogs),
      edges: output?.connections ?? new Map(edges),
    }
  }

  type DocumentState = {
    catalogs: ReadonlyMap<string, Catalogs.Catalog>
    edges: ReadonlyMap<string, ReadonlySet<string>>
  }

  /** Catalogs reachable from a served document's module scripts; every catalog when none resolve. */
  async function documentCatalogs(
    html: string,
    filename: string,
    resolve: Host['resolve'],
    { catalogs, edges }: DocumentState,
  ) {
    const reachable = new Set<string>()

    const add = (specifier: string) => {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(specifier)) return

      const path = specifier.split(/[?#]/)[0]!

      // Vite's inline-module proxies point back at the document itself.
      if (/\.html?$/i.test(path)) return

      reachable.add(
        sourceId(
          path.startsWith('/')
            ? Path.join(root, path)
            : Path.resolve(Path.dirname(filename), path),
        ),
      )
    }

    // Vite rewrites inline modules into proxy URLs before this hook runs, so
    // the document on disk supplies their imports beside the served markup.
    const original = await Fs.readFile(filename, 'utf8').catch(() => html)

    for (const document of new Set([html, original]))
      for (const [, attributes, content] of document.matchAll(
        /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
      )) {
        if (!/\btype\s*=\s*["']?module["']?/i.test(attributes!)) continue

        const source = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(
          attributes!,
        )
        const src = source?.[1] ?? source?.[2] ?? source?.[3]

        if (src) {
          add(src)
          continue
        }

        // Inline modules import relative to the document, as Vite's HTML
        // proxy resolves them; aliases and packages resolve through Vite.
        const module = 'inline.ts'
        const scan = Scan.modules({ [module]: content! })[module]!

        for (const specifier of [
          ...scan.imports.map((record) => record[0]),
          ...scan.dynamic,
        ]) {
          if (/^\.{0,2}\//.test(specifier)) {
            add(specifier)
            continue
          }
          if (specifier === 'zyzz' || specifier.startsWith('zyzz/')) continue

          const resolved = await resolve(specifier, filename).catch(() => null)
          if (!resolved || resource(resolved.id)) continue

          reachable.add(
            eligible(resolved.id) ? sourceId(resolved.id) : resolved.id,
          )
        }
      }

    if (![...reachable].some((id) => edges.has(id)))
      return [...catalogs.values()]

    for (const id of reachable)
      for (const target of edges.get(id) ?? []) reachable.add(target)

    return [...catalogs]
      .filter(([key]) => reachable.has(key.split('\0')[0]!))
      .map(([, configuration]) => configuration)
  }

  /** Catalogs contributed by the modules an HTML entry bundles; every catalog without an entry chunk. */
  function entryCatalogs(
    bundle?: Rollup.OutputBundle,
    chunk?: Rollup.OutputChunk,
  ) {
    if (!catalogs.size || !bundle || !chunk) return [...catalogs.values()]

    const reached = new Set<string>()
    const visited = new Set<string>()

    function collect(name: string) {
      if (visited.has(name)) return

      visited.add(name)

      const output = bundle![name]
      if (output?.type !== 'chunk') return

      for (const id of Object.keys(output.modules))
        reached.add(sourceId(normalize(id)))

      for (const imported of [...output.imports, ...output.dynamicImports])
        collect(imported)
    }

    collect(chunk.fileName)

    // Links follow authored imports, so a configuration compiled away from the bundle still
    // initializes the pages that authored it.
    for (const id of reached)
      for (const target of links.get(id) ?? []) reached.add(target)

    return [...catalogs]
      .filter(([key]) => reached.has(key.split('\0')[0]!))
      .map(([, configuration]) => configuration)
  }

  /**
   * The modules an edit invalidates: those whose code or stylesheet differs from what Vite served.
   * A concurrent compile can already hold the edit, so outputs are not compared with each other.
   */
  async function changes(
    environment: DevEnvironment,
    after: Graph.compile.ReturnType,
    served: Served,
    modules: readonly EnvironmentModuleNode[],
    timestamp: number,
    edited: string,
    deleted: string | undefined,
  ) {
    // Portable build adapters share this module and do not require Vite.
    const { transformWithOxc, version } = await import('vite')
    const code = new Set<string>()
    const css = new Set<string>()

    for (const [
      entry,
      { code: current, css: stylesheet, imports },
    ] of served.entries) {
      const id = sourceId(entry.file)
      const next = after.modules[id]

      if (!next) continue

      // A stylesheet Vite never loaded has no module to invalidate.
      if (stylesheet !== undefined && stylesheet !== next.css)
        css.add(entry.file)

      // A stylesheet request can compile a module whose code was never transformed here.
      if (current === undefined) continue

      if (imports !== JSON.stringify(projects.get(environment)?.imports[id])) {
        code.add(entry.file)
        continue
      }

      if (current === next.code) continue

      // Generated type assertions can change without changing runtime bindings.
      const [left, right] = await Promise.all([
        transformWithOxc(current, entry.file, { sourcemap: false }),
        transformWithOxc(next.code, entry.file, { sourcemap: false }),
      ])

      if (left.code !== right.code) code.add(entry.file)
    }

    // An environment loads the announced outputs when it next requests each module, which a server
    // can postpone past later edits. Those edits compare against the announced outputs, so an
    // update the environment has not loaded yet is not announced again.
    for (const [entry, { code: current, css: stylesheet }] of served.entries) {
      const id = sourceId(entry.file)
      const next = after.modules[id]

      if (!next) continue

      if (stylesheet !== undefined && entry.css === stylesheet)
        entry.css = next.css

      if (current !== undefined && entry.code === current) {
        entry.code = next.code
        entry.imports = JSON.stringify(projects.get(environment)?.imports[id])
      }
    }

    if (
      served.shared !== undefined &&
      servedShared.get(environment) === served.shared
    )
      servedShared.set(environment, after.sharedCss ?? '')

    const stylesheets = new Set<string>()

    if (deleted !== undefined) stylesheets.add(cssId(deleted))
    if (
      served.shared !== undefined &&
      served.shared !== (after.sharedCss ?? '')
    )
      stylesheets.add(sharedId)
    for (const file of css) stylesheets.add(cssId(file))

    // Compiled modules the edit left unchanged skip Vite's own update; other modules, such as
    // plain JavaScript or assets, keep it.
    const affected = new Set(
      modules.filter((module) => {
        if (!module.id) return module.type !== 'asset'

        const file = normalize(module.id)

        return Object.hasOwn(after.modules, sourceId(file))
          ? code.has(file)
          : true
      }),
    )

    for (const file of code) {
      const module = environment.moduleGraph.getModuleById(file)
      if (!module) continue

      environment.moduleGraph.invalidateModule(
        module,
        new Set(),
        timestamp,
        true,
      )
      affected.add(module)
    }

    const sheets: EnvironmentModuleNode[] = []

    // The edited module's stylesheet updates first, ahead of stylesheets other modules share.
    for (const id of [...stylesheets].sort(
      (left, right) =>
        Number(right === cssId(edited)) - Number(left === cssId(edited)),
    ))
      // A server-rendered link loads the sheet as a direct request, which the browser never imports.
      for (const variant of [id, `${id}?direct`]) {
        const module = environment.moduleGraph.getModuleById(variant)
        if (!module) continue

        environment.moduleGraph.invalidateModule(
          module,
          new Set(),
          timestamp,
          true,
        )

        // An imported stylesheet accepts its own updates once a request transforms it. One that
        // does not was never evaluated, as when a server renders without loading it, so the
        // invalidation is the whole update.
        if (module.type === 'js' && !module.isSelfAccepting) continue

        sheets.push(module)
      }

    // A stylesheet accepts its own updates and only its module imports it, so it is never within
    // an import cycle. Vite proves that by walking every importer of the importing module, which
    // costs each stylesheet of a shared edit the whole graph, so stylesheet-only edits send the
    // same update directly. Edits that also change code keep Vite's single batched update.
    if (
      !affected.size &&
      sheets.length &&
      sheets.every((module) => module.isSelfAccepting)
    ) {
      // The client matches a linked stylesheet by its URL and an imported one by its hot
      // context, ignoring updates that name neither. Vite 8.3 registers hot contexts under
      // module URLs, where earlier versions register the browser's `/@id/` URL.
      const [major = 0, minor = 0] = version.split('.').map(Number)
      const wrapped = major < 8 || (major === 8 && minor < 3)
      const updates = sheets.map((module) => {
        const path =
          (wrapped || module.type === 'css') &&
          !module.url.startsWith('/') &&
          !module.url.startsWith('.')
            ? `/@id/${module.url.replace('\0', '__x00__')}`
            : module.url

        return {
          acceptedPath: path,
          explicitImportRequired: false,
          isWithinCircularImport: false,
          path,
          timestamp,
          type:
            module.type === 'css'
              ? ('css-update' as const)
              : ('js-update' as const),
        }
      })

      environment.logger.info(
        `hmr update ${updates.map((update) => update.path).join(', ')}`,
        { timestamp: true },
      )
      environment.hot.send({ type: 'update', updates })
      return []
    }

    for (const module of sheets) affected.add(module)

    return [...affected]
  }

  return {
    buildStart() {
      const previous = projects.get(this.environment)

      edgeMemos.delete(this.environment)
      reads.delete(this.environment)
      lookups.delete(this.environment)
      projects.delete(this.environment)

      // A rebuild walks its modules again, and the compiler reuses those that did not change.
      if (previous) project(this.environment).compiler = previous.compiler
    },
    config: {
      order: 'post',
      handler(config, env) {
        // Ordered after other config hooks, so plugin-provided aliases are visible.
        optimizeRuntime =
          env.command === 'serve' &&
          options.compiler !== false &&
          installed(config)

        if (native) return
        // Inline color-scheme changes cannot initialize Lightning's lowered helpers.
        // A build target without browsers, such as `node20` or `es2022`, implies no
        // CSS target, so the browser CSS target falls back to native light-dark().
        const target = config.build?.target
        return {
          build: {
            cssTarget:
              config.build?.cssTarget ??
              (target &&
              (Array.isArray(target) ? target : [target]).some((value) =>
                browserTarget.test(value),
              )
                ? target
                : ['chrome123', 'edge123', 'firefox120', 'safari17.5']),
          },
          css: {
            lightningcss: {
              targets: config.css?.lightningcss?.targets ?? {
                chrome: 123 << 16,
                edge: 123 << 16,
                firefox: 120 << 16,
                safari: (17 << 16) | (5 << 8),
              },
              exclude:
                (config.css?.lightningcss?.exclude ?? 0) |
                Lightning.Features.LightDark,
            },
          },
        }
      },
    },
    configEnvironment: {
      // Plugins without enforce settle their environment options first.
      order: 'post',
      handler(name, config) {
        if (!optimizeRuntime) return

        const optimizeDeps = config.optimizeDeps ?? {}
        const consumer =
          config.consumer ?? (name === 'client' ? 'client' : 'server')

        // Vite defaults server environments to noDiscovery. An include list there
        // would create an explicit optimizer that otherwise never exists.
        if (optimizeDeps.noDiscovery ?? consumer === 'server') return
        if (
          optimizeDeps.include?.includes(runtime) ||
          optimizeDeps.exclude?.some((id) => id === 'zyzz' || id === runtime)
        )
          return

        // Vite scans authored source, so the runtime import that compilation
        // adds first appears while a request transforms a module. Discovering
        // it then re-runs the optimizer, and modules loaded before the re-run
        // can keep a separate copy of a shared dependency such as React.
        return { optimizeDeps: { include: [runtime] } }
      },
    },
    configureServer(server) {
      devServer = server

      // Directory watches belong to the server, not module import dependencies.
      server.watcher.add(directories.slice(1))

      server.middlewares.use((request, response, next) => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname
        const file = assets.get(path)
        if (!file) return next()

        Fs.readFile(file).then((content) => {
          response.setHeader(
            'Content-Type',
            file.endsWith('.svg')
              ? 'image/svg+xml'
              : 'application/octet-stream',
          )
          response.setHeader('Cache-Control', 'no-cache')
          response.end(content)
        }, next)
      })
    },
    async configResolved(config) {
      root = await Fs.realpath(config.root)

      const includes = await Promise.all(
        (options.include ?? []).map((value) => pattern({ root, value })),
      )
      const bases = [...new Set(includes.map((entry) => entry.base))]

      // The root keeps the `app` namespace, so only bases outside it add source directories.
      directories = [root, ...bases.filter((base) => !contains(root, base))]

      // Portable build adapters share this module and do not require Vite.
      const { createFilter } = await import('vite')
      const patterns = [...configFiles, ...(options.exclude ?? [])]

      filter = createFilter(null, patterns, { resolve: root })
      exclusions.clear()
      nestedPackages.clear()
      roots.clear()
      walks.clear()

      if (includes.length) {
        scopes = bases
        scoped = createFilter(
          includes.map((entry) => entry.glob),
          null,
          { resolve: false },
        )
      } else {
        scopes = [root]
        scoped = undefined

        // A `zyzz.config.*` module marks the application's source directory.
        const configured = await configDirectories({ nested, root })
        if (configured.length) scopes = configured
      }

      if (native) return
      const lightning = (config.css.lightningcss ??= {})
      lightning.include =
        (lightning.include ?? 0) & ~Lightning.Features.LightDark
      lightning.exclude =
        (lightning.exclude ?? 0) | Lightning.Features.LightDark
    },
    enforce: 'pre',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        if (native) return

        // Server environments collect CSS without shipping it to browsers.
        const config = this.environment.config
        let unsupported: string | false | undefined =
          config.consumer === 'client' ? undefined : false

        for (const output of Object.values(bundle)) {
          if (output.type !== 'asset' || !output.fileName.endsWith('.css'))
            continue
          const source =
            typeof output.source === 'string'
              ? output.source
              : new TextDecoder().decode(output.source)
          const external = bundle[`${output.fileName}.map`]
          const inline = source.match(
            /\/\*# sourceMappingURL=data:application\/json(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=]+)\s*\*\//,
          )
          const previous =
            external?.type === 'asset'
              ? (JSON.parse(
                  typeof external.source === 'string'
                    ? external.source
                    : new TextDecoder().decode(external.source),
                ) as Mapping.EncodedSourceMap)
              : inline
                ? (JSON.parse(
                    Buffer.from(inline[1]!, 'base64').toString(),
                  ) as Mapping.EncodedSourceMap)
                : undefined
          const css = last(source, previous !== undefined)

          // The light-dark() exclusion also affects imported application CSS.
          if (unsupported !== false && css.includes('light-dark(')) {
            unsupported ??= lightDark({
              cssTarget: config.build.cssTarget,
              targets: config.css.lightningcss?.targets,
            })
            if (unsupported)
              this.error(`${output.fileName} uses light-dark(). ${unsupported}`)
          }

          const result = Namespaces.bundle(css, previous)
          let restored = AtRules.rename(
            AtRules.rename(
              result.css,
              '-zyzz-ffv-000000000',
              'font-feature-values',
            ),
            '-zyzz-fpv-000000000',
            'font-palette-values',
          )
          if (result.map && external?.type === 'asset')
            external.source = JSON.stringify(result.map)
          if (result.map && inline)
            restored = restored.replace(
              inline[0],
              `/*# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(result.map)).toString('base64')} */`,
            )
          output.source = restored
        }
      },
    },
    async watchChange(file, change) {
      // A removed file leaves the watcher, so a later compile that reads it again adds it again.
      if (change.event === 'delete') watched.delete(file)

      await updateDiscovery(this.environment, file, change.event)
    },
    async hotUpdate({ file, modules, timestamp, type, server }) {
      const state = entries(this.environment)
      const before = projects.get(this.environment)?.outcome
      // Concurrent transforms update entries while this compiles, so the served output is read now.
      const served: Served = {
        entries: new Map(
          [...state.values()].map((entry) => [
            entry,
            { code: entry.code, css: entry.css, imports: entry.imports },
          ]),
        ),
        shared: servedShared.get(this.environment),
      }

      // The merged development graph compares module outputs before and after the edit, so
      // only modules whose code or stylesheet changed update.
      if (!native && before && 'result' in before) {
        await updateDiscovery(this.environment, file, type)

        // The edited module merges its new source through a compile of its own closure. A module
        // its importers compile away, such as a theme, and a contribution source no module
        // imports have no entry, so the compile anchors at the file. Other inputs, such as
        // package files, recompile a closure that reads them.
        const project = projects.get(this.environment)
        const first = (() => {
          const own = state.get(file) ?? anchored(this.environment).get(file)
          if (own) return own

          if (
            !eligible(file) ||
            (!Object.hasOwn(project?.modules ?? {}, sourceId(file)) &&
              !eager(file, this.environment))
          )
            return [
              ...state.values(),
              ...anchored(this.environment).values(),
            ].find((entry) => entry.files.has(file))

          const anchor = {
            compiler: compiler(this.environment),
            environment: this.environment,
            file,
            files: new Set([file]),
          }

          if (type !== 'delete') anchored(this.environment).set(file, anchor)

          return anchor
        })()
        if (!first && !removed.get(this.environment)?.has(file)) return modules

        // A new source merges like an edit, so only the outputs it changes update. It can also
        // satisfy an import that failed, which its own closure never reaches, so while a module
        // fails, every closure recompiles.
        const compiled =
          first &&
          (type === 'update' ||
            (type === 'create' && !failures.get(this.environment)?.size)) &&
          eligible(file)
            ? await compile(first, {
                resolve: resolver(this.environment),
                watch: (file) => watch(server, file),
                asset: async (file) => file,
              }).then(
                () => true,
                () => false,
              )
            : false

        // No request reads an anchor's output, so its memo would only retain the merged result.
        if (first && state.get(first.file) !== first) outputs.delete(first)

        const after = projects.get(this.environment)?.outcome

        if (compiled && after && 'result' in after)
          return await changes(
            this.environment,
            after.result,
            served,
            modules,
            timestamp,
            file,
            type === 'delete' ? file : undefined,
          )
      }

      const previous = [...state.values()].map((entry) => ({
        code: entry.code,
        file: entry.file,
        imports: entry.imports,
      }))

      await updateDiscovery(this.environment, file, type)

      // Anchored compiles also read inputs, such as packages, that no served closure reaches.
      const readers = [
        ...state.values(),
        ...anchored(this.environment).values(),
      ]
      const first = readers.find(
        (entry) => entry.files.has(file) || eager(file, this.environment),
      )
      if (!first && !removed.get(this.environment)?.has(file)) return modules

      // Failed edits retain normal invalidation so Vite reports errors on reload.
      const output =
        first && type === 'update' && eligible(file)
          ? await compile(
              first,
              {
                resolve: resolver(this.environment),
                watch: (file) => watch(server, file),
                asset: async (file) => file,
              },
              undefined,
              true,
              true,
            ).catch(() => undefined)
          : undefined
      const javascriptChanged = await (async () => {
        if (!output) return true

        // Portable build adapters share this module and do not require Vite.
        const { transformWithOxc } = await import('vite')
        const changed = await Promise.all(
          previous.map(async (entry) => {
            const code = output.modules[sourceId(entry.file)]?.code
            if (
              entry.imports !==
              JSON.stringify(output.imports[sourceId(entry.file)])
            )
              return true
            if (entry.code === code) return false
            if (entry.code === undefined || code === undefined) return true

            // Generated type assertions can change without changing runtime bindings.
            const [before, after] = await Promise.all([
              transformWithOxc(entry.code, entry.file, { sourcemap: false }),
              transformWithOxc(code, entry.file, { sourcemap: false }),
            ])
            return before.code !== after.code
          }),
        )
        return changed.some(Boolean)
      })()
      // Compiler-only inputs have watch edges, but their stylesheets update separately.
      const affected = new Set(
        modules.filter(
          (module) =>
            javascriptChanged ||
            (module.id
              ? !output?.modules[sourceId(module.id)]
              : module.type !== 'asset'),
        ),
      )
      const ids = new Set<string>()
      if (type === 'delete') ids.add(cssId(file))

      for (const entry of readers) {
        if (!entry.files.has(file) && !eager(file, this.environment)) continue

        // Theme scopes affect CSS even when Vite's JavaScript import was erased.
        // Rewritten importers can lose a source edge, so changed bindings must update together.
        if (javascriptChanged) ids.add(entry.file)
        for (const id of [cssId(entry.file), sharedId])
          ids.add(id).add(`${id}?direct`)
      }

      for (const id of ids) {
        const module = this.environment.moduleGraph.getModuleById(id)
        if (!module) continue

        this.environment.moduleGraph.invalidateModule(
          module,
          new Set(),
          timestamp,
          true,
        )
        affected.add(module)
      }

      return [...affected]
    },
    load: {
      filter: { id: ownIds },
      async handler(id) {
        id = id.split('?', 1)[0]!

        // The chunk that holds a build's stylesheet renders after every module compiled.
        if (id === modulesId) return ''

        const file =
          id === sharedId
            ? undefined
            : decodeURIComponent(id.slice(prefix.length, -4))
        let entry =
          file === undefined
            ? entries(this.environment).values().next().value
            : entries(this.environment).get(file)
        // A pruned JavaScript module can leave its stylesheet loaded in the browser.
        if (!entry && file && removed.get(this.environment)?.has(file))
          return ''

        // Server rendering links the stylesheets of modules this environment has not transformed
        // yet, so a development request compiles the module where the browser loads it.
        if (!entry && this.environment.mode === 'dev') {
          const anchor =
            file ??
            (
              await discover(this.environment, {
                asset: async (file) => file,
                resolve: resolver(this.environment),
                watch: watcher(this),
              })
            )
              .keys()
              .next().value

          if (anchor !== undefined && eligible(anchor)) {
            entry = {
              compiler: compiler(this.environment),
              environment: this.environment,
              file: anchor,
              files: new Set([anchor]),
            }
            entries(this.environment).set(anchor, entry)
            anchors.get(this.environment)?.delete(anchor)
          }
        }

        if (!entry) throw new Error(`Unknown Zyzz stylesheet: ${file}`)

        const host: Host = {
          resolve:
            this.environment.mode === 'dev'
              ? resolver(this.environment)
              : (source, importer) => this.resolve(source, importer),
          watch: watcher(this),
          asset: async (file) => {
            const reference = this.emitFile({
              type: 'asset',
              name: Path.basename(file).replace(/[?#%]/g, '_'),
              source: await Fs.readFile(file),
            })

            // Vite's CSS asset placeholder preserves its configured base and output naming.
            return `__VITE_ASSET__${reference}__`
          },
        }
        if (id === sharedId) {
          const shared = await compile(entry, host, undefined, true)

          servedShared.set(this.environment, shared.graphSharedCss)
          return {
            code:
              this.environment.config.command === 'build'
                ? protect(shared.sharedCss)
                : shared.sharedCss,
            map: mapped(this.environment)
              ? (shared.sharedCssMap ?? null)
              : null,
          }
        }

        const { output } = await compile(entry, host)

        entry.css = output.css
        return { code: output.css, map: physical(output.cssMap) }
      },
    },
    name: 'zyzz',
    async renderChunk(_, chunk, output, meta) {
      if (native || !chunk.moduleIds.includes(modulesId)) return null

      const css = protect(rules(this.environment, meta.chunks))
      const { code } = await processed(this, 'vite:css', css)
      // Vite injects the stylesheets of other formats from scripts, which no later hook reads.
      const bounded =
        output.format === 'es' ||
        output.format === 'cjs' ||
        !this.environment.config.build.cssCodeSplit
          ? `${bounds[0]}${code}${bounds[1]}`
          : code

      // Vite reads this module's stylesheet when it renders the chunk, after this hook.
      await processed(this, 'vite:css-post', bounded)
      return null
    },
    resolveId: { filter: { id: ownIds }, handler: (id) => id },
    transform: {
      // Plugins cost one call per module, and most modules of a build are packages or styles.
      filter: { id: /\.[cm]?[jt]sx?(?:\?|$)/ },
      async handler(code, id) {
        const split =
          id.includes('tsr-split') &&
          new URLSearchParams(id.split('?')[1]).has('tsr-split')
        id = normalize(id)

        if (!eligible(id)) return

        const state = entries(this.environment)
        let entry = state.get(id)

        if (!entry) {
          entry = {
            compiler: compiler(this.environment),
            environment: this.environment,
            file: id,
            files: new Set([id]),
          }
          state.set(id, entry)
          // The entry supersedes the anchor an earlier edit created, whose closure read the source
          // from disk rather than from the load hooks.
          anchors.get(this.environment)?.delete(id)
          removed.get(this.environment)?.delete(id)
        }

        entry.source = code

        const { imports, output } =
          settled(entry) ??
          (await compile(
            entry,
            {
              resolve:
                this.environment.mode === 'dev'
                  ? resolver(this.environment)
                  : (source, importer) => this.resolve(source, importer),
              watch: watcher(this),
              asset: async (file) => {
                const reference = this.emitFile({
                  type: 'asset',
                  name: Path.basename(file).replace(/[?#%]/g, '_'),
                  source: await Fs.readFile(file),
                })

                // Vite's CSS asset placeholder preserves its configured base and output naming.
                return `__VITE_ASSET__${reference}__`
              },
            },
            code,
          ))
        const map = mapped(this.environment) ? physical(output.map) : null

        // Edits compare what the server last sent, and a build sends nothing twice.
        if (this.environment.mode === 'dev') {
          entry.imports = JSON.stringify(imports[sourceId(entry.file)])
          entry.code = output.code
        }

        if (native) return { code: output.code, map }

        // Keep the CSS dependency even when the current graph has no live rules.
        // Later edits can introduce styles without changing this import boundary.
        const offset = prologue(output.code)
        // Rewritten code can name classes of modules that tree-shaking drops. Other modules
        // without rules never link a build's stylesheet from their chunks.
        const styled = output.css.trim() || output.code !== code
        const imported = [
          sharedId,
          ...(this.environment.mode === 'build' && styled ? [modulesId] : []),
        ].map((id) => `import ${JSON.stringify(id)};`)
        // The inserted dependencies shift only generated positions after the prologue.
        const before = output.code.slice(0, offset)
        const insertionLine = before.split('\n').length
        const insertionColumn = before.length - (before.lastIndexOf('\n') + 1)
        const stylesheetImport =
          this.environment.mode === 'dev'
            ? `\nimport ${JSON.stringify(cssId(id))};`
            : ''

        if (this.environment.mode === 'build')
          project(this.environment).compiled.set(sourceId(id), output)

        const transformed = {
          code: `${before}\n${imported.join('')}\n${output.code.slice(offset)}${stylesheetImport}`,
          map: map && {
            ...map,
            mappings: insert(map.mappings, insertionLine - 1, insertionColumn),
          },
        }

        if (split) {
          // TanStack's dead-code elimination does not track TypeScript namespace
          // bindings. Lower them before splitting, leaving JSX for the framework plugin.
          const { transformWithOxc } = await import('vite')
          return transformWithOxc(
            transformed.code,
            id,
            { jsx: 'preserve' },
            transformed.map ?? undefined,
          )
        }

        return transformed
      },
    },
    transformIndexHtml: {
      order: 'post',
      async handler(html, context) {
        if (native || options.script === false) return

        // Development compiles the whole project on request and keeps the
        // catalogs the document's scripts reach; a build scopes them to the
        // source graphs its entry chunk bundles.
        const configurations = await (async () => {
          if (!context.server)
            return entryCatalogs(context.bundle, context.chunk)

          const state = await initializations(context.server)

          const environment = context.server.environments.client

          return await documentCatalogs(
            html,
            context.filename,
            resolver(environment),
            state,
          )
        })()
        // Saved preferences apply before any other script or visible content.
        return Catalogs.scripts(configurations).map((children) => ({
          children,
          injectTo: 'head-prepend' as const,
          tag: 'script',
        }))
      },
    },
  }
}

/** A compiled module, and the resolutions of the graph that compiled it. */
type Compiled = {
  readonly imports: Readonly<
    Record<string, Readonly<Record<string, string | null>>>
  >
  readonly output: Graph.compile.ReturnType['modules'][string]
}

/** One module's import edges: its resolutions and, in order, its visits and contract reads. */
type Edges = {
  lazy: ReadonlySet<string>
  resolutions: Readonly<Record<string, string | null>>
  steps: readonly (string | { id: string; physical: string })[]
  text: string
}

type Entry = {
  code?: string
  compiler: Graph.create.ReturnType
  /** The stylesheet Vite last loaded for this module. */
  css?: string | undefined
  environment: Environment
  file: string
  files: Set<string>
  imports?: string
  /** The code Vite last passed to the transform, until a watcher event changes the file. */
  source?: string | undefined
}

type Host = {
  asset: (file: string) => Promise<string>
  resolve: (
    source: string,
    importer: string,
  ) => Promise<{
    external?: boolean | 'absolute' | 'relative'
    id: string
  } | null>
  watch: (file: string) => void
}

type Lookups = {
  contracts: Map<
    string,
    Promise<{ contract: string | undefined; files: ReadonlySet<string> }>
  >
  /** Files each settled contract read, so an edit to one drops only its contracts. */
  read: Map<string, ReadonlySet<string>>
  resolutions: Map<string, ReturnType<Host['resolve']>>
}

/** One environment's merged source graph and its last compilation. */
type Project = {
  /** A build's transformed modules, whose rules its stylesheet holds. */
  compiled: Map<string, Compiled['output']>
  compiler: Graph.create.ReturnType
  contracts: Record<string, string>
  /** A build's contribution sources, which merge once before any module compiles. */
  contributed: Promise<void> | undefined
  /** Compiles a closure alone while the merged graph fails. */
  fallback: Graph.create.ReturnType
  imports: Record<string, Record<string, string | null>>
  modules: Record<string, string>
  outcome:
    | { readonly error: unknown }
    | { readonly result: Graph.compile.ReturnType }
    | undefined
  /** The scheduled compile that merged changes wait for. */
  pending: Promise<void> | undefined
  /** Whether merged changes await a compile. */
  stale: boolean
}

/** What an environment served when an edit arrived. */
type Served = {
  entries: ReadonlyMap<
    Entry,
    {
      code: string | undefined
      css: string | undefined
      imports: string | undefined
    }
  >
  shared: string | undefined
}

/** Matches build targets that name a browser version, as Vite's CSS target conversion does. */
const browserTarget = /^(chrome|edge|firefox|safari|ios|opera|ie)([0-9.]+)$/

/**
 * Checks that CSS targets keep native `light-dark()`, which inline color-scheme changes require.
 * @returns A reason when a target lowers `light-dark()` or cannot be verified, otherwise `false`.
 */
function lightDark(options: lightDark.Options): string | false {
  const target = options.cssTarget
  const browsers: string[] = []

  for (const value of Array.isArray(target) ? target : [target]) {
    const match = value ? browserTarget.exec(value) : null
    if (!match)
      return `Zyzz cannot verify light-dark() support for CSS target: ${value}. Set build.cssTarget to Chrome/Edge 123+, Firefox 120+, or Safari/iOS 17.5+.`
    browsers.push(`${match[1] === 'ios' ? 'ios_saf' : match[1]} ${match[2]}`)
  }

  for (const targets of [
    Lightning.browserslistToTargets(browsers),
    options.targets ?? {},
  ]) {
    const result = Lightning.transform({
      code: new TextEncoder().encode('.theme{color:light-dark(white,black)}'),
      filename: 'zyzz-theme-target.css',
      targets,
    })
    if (!new TextDecoder().decode(result.code).includes('light-dark('))
      return 'Zyzz keeps light-dark() native, which these CSS targets would lower. Set build.cssTarget and css.lightningcss.targets to Chrome/Edge 123+, Firefox 120+, or Safari/iOS 17.5+.'
  }

  return false
}

declare namespace lightDark {
  type Options = {
    cssTarget: string | readonly string[] | false | undefined
    targets: Lightning.Targets | undefined
  }
}

/** Renames the at-rules that Lightning CSS cannot parse until the bundle holds the stylesheet. */
function protect(css: string) {
  return AtRules.rename(
    AtRules.rename(
      Namespaces.protect(css),
      'font-feature-values',
      '-zyzz-ffv-000000000',
    ),
    'font-palette-values',
    '-zyzz-fpv-000000000',
  )
}

/**
 * Moves the rules of a build's modules to the end of the stylesheet Vite joined them into, so
 * they win the ties that imported stylesheets would otherwise take by loading later. A mapped
 * stylesheet keeps every position its map refers to.
 */
function last(css: string, mapped: boolean) {
  const start = css.indexOf(bounds[0])
  const end = css.indexOf(bounds[1], start)
  if (start === -1 || end === -1) return css

  const before = css.slice(0, start)
  const after = css.slice(end + bounds[1].length)
  const rules = css.slice(start + bounds[0].length, end)
  if (mapped)
    return `${before}${bounds[0].replace(/./g, ' ')}${rules}${bounds[1].replace(/./g, ' ')}${after}`

  const rest = (before + after).trimEnd()

  return rest ? `${rest}\n${rules}` : rules
}

/** Runs one of Vite's own CSS transforms on the stylesheet of a build's modules. */
async function processed(
  context: Rollup.PluginContext,
  name: 'vite:css' | 'vite:css-post',
  css: string,
) {
  const hook = context.environment.plugins.find(
    (plugin) => plugin.name === name,
  )?.transform
  const handler = typeof hook === 'object' ? hook.handler : hook
  if (!handler) throw new Error(`Zyzz builds require the ${name} plugin.`)

  // Vite's transforms read the environment, resolution, and emitted files, which both contexts have.
  const result = await handler.call(
    context as Rollup.TransformPluginContext,
    css,
    modulesId,
  )

  return result as { code: string }
}

/** Whether discovery skips a directory entry: hidden entries, dependencies, build output, and tests. */
function skipped(name: string) {
  return (
    name.startsWith('.') ||
    [
      'node_modules',
      'dist',
      'build',
      'coverage',
      'test',
      'tests',
      '__tests__',
      'fixtures',
      '__fixtures__',
    ].includes(name)
  )
}

/** Whether `file` is `directory` or lies below it, outside any `node_modules`. */
function contains(directory: string, file: string) {
  const relative = Path.relative(directory, file)

  return (
    relative !== '..' &&
    !relative.startsWith(`..${Path.sep}`) &&
    !Path.isAbsolute(relative) &&
    !relative.split(Path.sep).includes('node_modules')
  )
}

/**
 * Resolves an `include` entry against the Vite root. A glob splits at its first segment with
 * glob syntax into the physical directory discovery walks and an absolute pattern. A plain path
 * names one file, or every module below a directory.
 */
async function pattern(options: pattern.Options) {
  const { root, value } = options

  // Windows paths separate segments with either slash.
  const segments = value.split(Path.sep === '\\' ? /[\\/]/ : '/')
  const index = segments.findIndex((segment) => /[*?[\]{}()!]/.test(segment))
  const prefix = index === -1 ? value : segments.slice(0, index).join('/')
  const file = await Fs.realpath(Path.resolve(root, prefix || '.')).catch(
    () => {
      throw new Error(
        `Zyzz include patterns must start in an existing directory: ${value}`,
      )
    },
  )
  const posix = file.split(Path.sep).join('/')
  const directory = (await Fs.stat(file)).isDirectory()

  if (index !== -1) {
    if (!directory)
      throw new Error(
        `Zyzz include patterns must start in an existing directory: ${value}`,
      )

    return { base: file, glob: `${posix}/${segments.slice(index).join('/')}` }
  }

  return directory
    ? { base: file, glob: `${posix}/**` }
    : { base: Path.dirname(file), glob: posix }
}

/**
 * Finds the directories holding a `zyzz.config.*` module below the Vite root, by name alone.
 * The walk skips the directories discovery skips, including nested packages.
 */
async function configDirectories(options: configDirectories.Options) {
  const { nested, root } = options
  const found: string[] = []

  async function walk(directory: string): Promise<void> {
    for (const item of await Fs.readdir(directory, { withFileTypes: true })) {
      if (skipped(item.name)) continue

      const file = Path.join(directory, item.name)

      if (item.isDirectory()) {
        if (!nested(file)) await walk(file)
      } else if (
        item.isFile() &&
        /^zyzz\.config\.[cm]?[jt]sx?$/.test(item.name) &&
        !found.includes(directory)
      )
        found.push(directory)
    }
  }

  await walk(root)

  // A configuration directory inside another adds nothing to the outer directory's walk.
  return found.filter(
    (directory) =>
      !found.some((other) => other !== directory && contains(other, directory)),
  )
}

declare namespace configDirectories {
  type Options = {
    /** Whether discovery skips a directory as a nested package. */
    readonly nested: (directory: string) => boolean
    /** The physical Vite root. */
    readonly root: string
  }
}

declare namespace pattern {
  type Options = {
    /** The physical Vite root that relative entries resolve against. */
    readonly root: string
    /** The `include` entry: a glob, a file, or a directory. */
    readonly value: string
  }
}

/**
 * The end of a module's hashbang and directive prologue, where an added import keeps directives
 * first. Source without a leading string literal skips parsing.
 */
function prologue(code: string) {
  let index = code.startsWith('#!') ? code.indexOf('\n') + 1 : 0
  const start = index

  for (;;) {
    while (index < code.length && /\s/.test(code[index]!)) index++

    if (code.startsWith('//', index)) {
      const end = code.indexOf('\n', index)
      index = end === -1 ? code.length : end
    } else if (code.startsWith('/*', index)) {
      const end = code.indexOf('*/', index + 2)
      index = end === -1 ? code.length : end + 2
    } else break
  }

  if (code[index] !== "'" && code[index] !== '"') return start

  const id = 'source.tsx'

  return Scan.modules({ [id]: code })[id]!.prologue || start
}

/**
 * Moves encoded mappings for two lines inserted at a generated position. Segments at or past
 * `column` on `line` start the line after the insertion, and every later line moves down by two.
 * Other fields stay relative to the segment before them, which keeps its order.
 */
function insert(mappings: string, line: number, column: number) {
  const lines = mappings.split(';')
  const text = lines[line]

  if (text === undefined) return mappings

  let generated = 0
  let split = -1
  let position = 0
  const segments = text ? text.split(',') : []

  for (const [index, segment] of segments.entries()) {
    const [delta] = Vlq.decode(segment)

    generated += delta!

    if (generated >= column) {
      split = index
      position = generated
      break
    }
  }

  if (split === -1) {
    lines.splice(line + 1, 0, '', '')
    return lines.join(';')
  }

  const moved = segments.slice(split)
  const fields = Vlq.decode(moved[0]!)

  fields[0] = position - column
  moved[0] = Vlq.encode(fields)
  lines.splice(line, 1, segments.slice(0, split).join(','), '', moved.join(','))

  return lines.join(';')
}

/** Whether two records, such as import resolutions, hold the same entries. */
function same<value>(
  left: Readonly<Record<string, value>> | undefined,
  right: Readonly<Record<string, value>>,
  compare: (left: value | undefined, right: value) => boolean = Object.is,
): boolean {
  if (!left) return false

  const keys = Object.keys(right)
  if (Object.keys(left).length !== keys.length) return false

  return keys.every((key) => compare(left[key], right[key]!))
}

/**
 * Whether `zyzz/runtime` resolves inside node_modules from the Vite root. Vite
 * optimizes a discovered import only there, so linked and aliased copies stay
 * source modules beside the other entrypoints.
 */
function installed(config: UserConfig) {
  const aliases = config.resolve?.alias ?? {}
  const entries = Array.isArray(aliases)
    ? aliases
    : Object.entries(aliases).map(([find, replacement]) => ({
        find,
        replacement,
      }))

  // Matches Vite's alias semantics: a string entry covers its subpaths.
  if (
    entries.some((entry) =>
      typeof entry.find === 'string'
        ? runtime === entry.find || runtime.startsWith(`${entry.find}/`)
        : entry.find.test(runtime),
    )
  )
    return false

  try {
    const require = createRequire(
      Path.join(Path.resolve(config.root ?? ''), 'package.json'),
    )

    // Vite keeps a symlinked package at its node_modules path, which Node dereferences.
    if (config.resolve?.preserveSymlinks)
      return (require.resolve.paths('zyzz') ?? []).some((directory) =>
        existsSync(Path.join(directory, 'zyzz/package.json')),
      )

    return require.resolve(runtime).split(Path.sep).includes('node_modules')
  } catch {
    return false
  }
}

// Vite forwards `scan` to `resolveId` hooks but leaves it out of its public types.
type ScanOptions = NonNullable<
  Parameters<DevEnvironment['pluginContainer']['resolveId']>[2]
> & { scan: boolean }

const scan: ScanOptions = { scan: true }

/**
 * Resolves imports read from source before other plugins transform their
 * importers. Marking them as scans, as Vite's dependency scanner does, keeps the
 * optimizer from discovering their dependencies and lets plugins tell them apart
 * from imports that reach the module graph.
 */
function resolver(environment: DevEnvironment): Host['resolve'] {
  return (source, importer) =>
    environment.pluginContainer.resolveId(source, importer, scan)
}

// Vite and Vitest load their own configuration modules, which application code never imports.
const configFiles = [
  /\/vite(?:st)?\.config\.[^/]+$/,
  /\/vitest\.workspace\.[^/]+$/,
]
const prefix = '\0zyzz:'
const ownIds = new RegExp(`^${prefix}`)
const runtime = 'zyzz/runtime'
const sharedId = `${prefix}shared.css`
/** Holds the rules of every module a build bundles. */
const modulesId = `${prefix}modules.css`
/** Enclose the rules of a build's modules until its stylesheets move them last. */
const bounds = ['.zyzz-start{--zyzz:0}', '.zyzz-end{--zyzz:1}'] as const

function cssId(file: string) {
  return `${prefix}${encodeURIComponent(file)}.css`
}

/** Vite integration configuration. */
export declare namespace zyzz {
  /** Source optimization and initialization injection remain enabled by default. */
  type Options = {
    /** False retains authored calls and requires explicit identities where needed. */
    readonly compiler?: boolean | undefined
    /**
     * Source modules left out of discovery and transforms. Globs resolve against the
     * Vite root unless they start with `**`, and regular expressions test absolute paths.
     * Imports of excluded modules stay runtime imports. Vite and Vitest configuration
     * modules are always excluded.
     */
    readonly exclude?: readonly (RegExp | string)[] | undefined
    /**
     * Globs, files, or directories that discovery scans, absolute or relative to the Vite root.
     * Setting them skips the `zyzz.config.*` search and nested-package skipping, and `exclude`
     * still applies. A pattern must start in an existing directory, and directories outside the
     * Vite root become source directories. Modules the application imports compile either way.
     */
    readonly include?: readonly string[] | undefined
    /** Native context captured at creation. Disables CSS delivery and initialization scripts. */
    readonly native?: Graph.compile.Options['native']
    /** Include the CSS reset. Defaults to false. */
    readonly reset?: boolean | undefined
    /**
     * Inline each configuration's `script()` at the start of index.html's head.
     * False skips injection for documents that inline the script themselves.
     */
    readonly script?: boolean | undefined
  }
}
