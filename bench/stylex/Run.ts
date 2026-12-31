/**
 * Compares the Zyzz and StyleX Rust compilers, and their Vite builds, in alternating isolated
 * processes.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import type * as Corpus from './Corpus.js'

// Node runs this file directly, so the corpus loads by its TypeScript path.
const { names, projects } = (await import(
  new URL('./Corpus.ts', import.meta.url).href
)) as typeof Corpus

const cold = Number(process.env.STYLEX_BENCH_COLD ?? 10)
const commit =
  process.env.STYLEX_BENCH_COMMIT ?? '8aad6b615170471684021562e3898a2e0df594c9'
const lanes = (
  process.env.STYLEX_BENCH_LANES ?? 'zyzz,stylex-rust,stylex-babel'
).split(',')
const rounds = Number(process.env.STYLEX_BENCH_ROUNDS ?? 5)
const workloads = process.env.STYLEX_BENCH_WORKLOADS?.split(',') ?? names

const root = Path.resolve(import.meta.dirname, '../..')
const results = Path.join(root, 'bench/results/stylex')
const stylex = Path.join(results, 'checkout')
const plugin = Path.join(stylex, 'packages/@stylexjs/rust-plugin')
const target = ChildProcess.execFileSync('rustc', ['-vV'], {
  encoding: 'utf8',
}).match(/^host: (.+)$/m)![1]!

// StyleX pins Yarn 1 through its lockfile.
const yarn = ['--yes', 'yarn@1.22.22']

const run = (command: string, args: readonly string[], cwd: string) =>
  ChildProcess.execFileSync(command, args, {
    cwd,
    // StyleX publishes its addon from this toolchain.
    env: { ...process.env, RUSTUP_TOOLCHAIN: '1.100.0' },
    stdio: 'inherit',
  })

Fs.mkdirSync(results, { recursive: true })

if (!Fs.existsSync(stylex))
  run('git', ['clone', 'https://github.com/meta/stylex.git', stylex], root)

run('git', ['fetch', 'origin', commit], stylex)
run('git', ['checkout', '--force', '--quiet', commit], stylex)
// A named target selects the profile StyleX publishes, with link-time optimization.
run('node', ['scripts/build.cjs', '--target', target], plugin)

// The Vite plugin and its Babel compiler build from the same commit.
run(
  'npx',
  [...yarn, 'install', '--frozen-lockfile', '--ignore-scripts'],
  stylex,
)

for (const name of [
  'style-value-parser',
  '@stylexjs/shared',
  '@stylexjs/stylex',
  '@stylexjs/babel-plugin',
  '@stylexjs/unplugin',
])
  run('npx', [...yarn, 'workspace', name, 'build'], stylex)

// Lanes compare only while every compiler renders the authored styles.
ChildProcess.execFileSync(
  process.execPath,
  [
    Path.join(import.meta.dirname, 'Check.ts'),
    stylex,
    lanes.join(','),
    workloads.join(','),
  ],
  { cwd: root, stdio: 'inherit' },
)

/** Median of each process, keyed by `lane/workload/operation`. */
const medians = new Map<string, number[]>()

function record(key: string, value: number): void {
  medians.set(key, [...(medians.get(key) ?? []), value])
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)

  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2
}

function worker(file: string, ...args: readonly string[]): string {
  return ChildProcess.execFileSync(
    process.execPath,
    [Path.join(import.meta.dirname, file), ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'production' },
      maxBuffer: 1 << 28,
    },
  )
}

// Machine speed drifts over a long run, so each round reverses the lane order.
for (let round = 0; round < rounds; round++)
  for (const lane of round % 2 ? [...lanes].reverse() : lanes) {
    for (const line of worker(
      'Worker.ts',
      'warm',
      lane,
      stylex,
      workloads.join(','),
    )
      .trim()
      .split('\n')) {
      const result = JSON.parse(line) as {
        build: number[]
        edit?: number[]
        workload: string
      }

      record(`${lane}/${result.workload}/build`, median(result.build))
      if (result.edit)
        record(`${lane}/${result.workload}/edit`, median(result.edit))
    }

    console.error(`round ${round + 1}/${rounds}: ${lane}`)
  }

// StyleX caches V8 bytecode on disk, which its first processes write.
for (let index = -4; index < cold; index++)
  for (const lane of index % 2 ? [...lanes].reverse() : lanes) {
    const result = JSON.parse(
      worker('Worker.ts', 'cold', lane, stylex, 'project-100'),
    ) as {
      build: number
      load: number
      memory: number
    }

    if (index < 0) continue

    record(`${lane}/cold/build`, result.build)
    record(`${lane}/cold/load`, result.load)
    record(`${lane}/cold/total`, result.build + result.load)
    record(`${lane}/cold/memory`, result.memory / 1024)
  }

// The `vite` lane builds the same elements without styles, so the rest is each library's cost.
const builders = ['vite', ...lanes]
const applications = projects.filter((name) => workloads.includes(name))

// The first round only fills disk and bytecode caches.
for (let round = -1; round < rounds; round++)
  for (const lane of round % 2 ? [...builders].reverse() : builders)
    for (const name of applications) {
      const result = JSON.parse(worker('Vite.ts', lane, stylex, name)) as {
        css: number
        duration: number
        javascript: number
      }

      if (round < 0) continue

      record(`${lane}/${name}/vite`, result.duration)
      record(`${lane}/${name}/css`, result.css / 1024)
      record(`${lane}/${name}/javascript`, result.javascript / 1024)
    }

Fs.writeFileSync(
  Path.join(results, 'results.json'),
  `${JSON.stringify(
    {
      cpu: Os.cpus()[0]!.model,
      medians: Object.fromEntries(medians),
      node: process.version,
      stylex: commit,
      zyzz: ChildProcess.execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
      }).trim(),
    },
    null,
    2,
  )}\n`,
)

/** Prints one row per workload, with the median and range of the process medians. */
function table(
  title: string,
  rows: readonly string[],
  key: (row: string) => string,
  columns: readonly string[] = lanes,
): void {
  console.log(
    `\n${title}\n\n| | ${columns.join(' | ')} |\n| --- |${' ---: |'.repeat(columns.length)}`,
  )

  for (const row of rows)
    console.log(
      `| ${row} | ${columns
        .map((lane) => {
          const values = medians.get(`${lane}/${key(row)}`)!

          return `${median(values).toPrecision(3)} (${Math.min(...values).toPrecision(3)}–${Math.max(...values).toPrecision(3)})`
        })
        .join(' | ')} |`,
    )
}

table('Full build, ms', workloads, (row) => `${row}/build`)
table(
  'Development rebuild after one module changes, ms',
  workloads.filter((row) => medians.has(`${lanes[0]}/${row}/edit`)),
  (row) => `${row}/edit`,
)
table(
  'New process, project-100, ms and MiB',
  ['load', 'build', 'total', 'memory'],
  (row) => `cold/${row}`,
)
table(
  'Vite production build, ms',
  applications,
  (row) => `${row}/vite`,
  builders,
)
table(
  'Vite stylesheet, gzip KiB',
  applications,
  (row) => `${row}/css`,
  builders,
)
table(
  'Vite JavaScript, gzip KiB',
  applications,
  (row) => `${row}/javascript`,
  builders,
)
