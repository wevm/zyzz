/**
 * Loads the Rust compiler addon for the current platform, falling back to its WebAssembly build.
 * @module
 */
import * as Fs from 'node:fs'
import * as Module from 'node:module'
import * as Path from 'node:path'
import * as Url from 'node:url'

/** Functions the Rust addon exports. Structured values cross as JSON strings. */
export type Exports = {
  /** Runs a named compiler operation on UTF-8 JSON input and returns its UTF-8 JSON result. */
  readonly call: (operation: string, input: string) => string
  /** An incremental graph compiler whose caches live as long as the instance. */
  readonly Graph: new () => {
    /** Compiles one JSON graph snapshot and returns its JSON result. */
    readonly compile: (input: string) => string
  }
  /** Version of the compiler crate, which also proves the addon loaded. */
  readonly version: () => string
}

/** Thrown when no addon build loads for the current platform. */
export class LoadError extends Error {
  /** Lists every candidate and why it failed. */
  constructor(failures: readonly (readonly [string, unknown])[]) {
    super(
      `Unable to load the Zyzz compiler addon for ${process.platform}-${process.arch}. Tried:\n${failures
        .map(
          ([candidate, error]) =>
            `- ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
        )
        .join('\n')}`,
    )
  }
  /** Stable namespaced error identifier. */
  override name = 'Addon.LoadError'
}

// Node caches native addons per process, so one resolved handle serves every caller.
let loaded: Exports | undefined

/**
 * Returns the addon, resolving it on first use.
 * Candidates are the repository's local build, the platform package, then the local and packaged
 * WebAssembly builds.
 * @returns The addon exports.
 * @throws {LoadError} If no candidate loads.
 */
export function load(): Exports {
  loaded ??= resolve()

  return loaded
}

function resolve(): Exports {
  // Creating a resolver reads package scopes, which a local addon never needs.
  const require = (candidate: string) =>
    Module.createRequire(import.meta.url)(candidate) as unknown
  const directory = Path.dirname(Url.fileURLToPath(import.meta.url))
  const failures: [string, unknown][] = []

  for (const target of targets()) {
    // Source and built modules both sit two levels below the package root.
    const local = Path.resolve(
      directory,
      '../../binding',
      `zyzz.${target}.node`,
    )

    for (const candidate of [local, `@zyzz/binding-${target}`]) {
      if (candidate === local && !Fs.existsSync(local)) continue

      try {
        if (candidate !== local) return require(candidate) as Exports

        // `require` would resolve the path again, which takes longer than loading the addon.
        const module = { exports: {} as Exports }

        process.dlopen(module, local)

        return module.exports
      } catch (error) {
        failures.push([candidate, error])
      }
    }
  }

  const wasi = Path.resolve(directory, '../../binding/wasi/zyzz.wasi.cjs')

  for (const candidate of [wasi, '@zyzz/binding-wasm32-wasi']) {
    if (candidate === wasi && !Fs.existsSync(wasi)) continue

    try {
      return require(candidate) as Exports
    } catch (error) {
      failures.push([candidate, error])
    }
  }

  throw new LoadError(failures)
}

/** Lists the napi-rs platform suffixes this process can load, most specific first. */
function targets(): readonly string[] {
  const { arch, platform } = process

  if (platform === 'darwin') return [`darwin-${arch}`, 'darwin-universal']
  if (platform === 'win32') return [`win32-${arch}-msvc`]
  if (platform === 'linux') return [`linux-${arch}-${musl() ? 'musl' : 'gnu'}`]

  return [`${platform}-${arch}`]
}

/** Detects musl libc, whose binaries differ from glibc builds. */
function musl(): boolean {
  // Both libraries install `ldd` as a script that names them. A report takes milliseconds.
  try {
    return Fs.readFileSync('/usr/bin/ldd', 'utf8').includes('musl')
  } catch {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined

    return !report?.header?.glibcVersionRuntime
  }
}
