# StyleX Rust Compiler

`Run.ts` compares Zyzz's Rust compiler with `@stylexjs/rust-plugin`, and with StyleX's Babel plugin for reference. It also times production Vite builds through each library's own plugin. StyleX has not published the Rust package, so the runner clones StyleX at a fixed commit into the ignored `bench/results/stylex/checkout`, then builds the addon with the profile and toolchain StyleX publishes from, and the Vite plugin beside it.

```sh
# The lanes load zyzz from dist/ and the release addon from binding/
pnpm build
rustup toolchain install 1.100.0 --profile minimal
pnpm exec playwright install chromium
node bench/stylex/Run.ts
```

| Variable                 | Default                         | Meaning                                              |
| ------------------------ | ------------------------------- | ---------------------------------------------------- |
| `STYLEX_BENCH_COLD`      | `10`                            | New processes measured per lane                      |
| `STYLEX_BENCH_COMMIT`    | `8aad6b6…`                      | StyleX commit to build                               |
| `STYLEX_BENCH_LANES`     | `zyzz,stylex-rust,stylex-babel` | Lanes to measure, in table order                     |
| `STYLEX_BENCH_ROUNDS`    | `5`                             | Processes per lane and Vite build, alternating order |
| `STYLEX_BENCH_TIME`      | `1000`                          | Minimum milliseconds sampled per operation           |
| `STYLEX_BENCH_WORKLOADS` | every workload                  | Workloads to measure, such as `product`              |

## Workloads

Both libraries compile TSX components that apply the same declarations to the same elements. The nine shared workloads from `Corpus.ts` are one module each. `project-100` and `project-1000` spread the application workload over modules of three styles. `product` takes 1,982 modules from the product styles in StyleX's own size benchmark, with legacy property names and numeric lengths rewritten as CSS.

The three projects also build as Vite applications. Their entry imports every component and mounts them with React.

`Check.ts` renders every workload and every built application in Chromium before timing, and compares computed styles with the authored CSS. StyleX applies its own shorthand and media query order, which changes a few `product` values, and Vite's CSS minifier changes a few more in both libraries.

## Measurements

| Table               | Boundary                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| Full build          | Source text to rewritten modules, source maps, and one deduplicated stylesheet in a warm process |
| Development rebuild | One changed module to its new code and the stylesheet its development server sends               |
| New process         | Importing the compiler and compiling `project-100`, plus peak memory                             |
| Vite build          | Loading the library's plugin and running `vite build` with default minification in a new process |

- StyleX keeps compiled rules for the life of a process. Full builds evict them before each sample, as in a new process, and rebuilds keep them.
- Every lane maps its rewritten modules. Neither library maps a build's sorted stylesheet. Zyzz's rebuilds also map their stylesheet, and StyleX's do not.
- Zyzz publishes a profile-guided addon, which on Linux x64 also places the functions that short processes execute together. StyleX publishes without profiles. Each lane measures what its package ships.
- The `vite` column builds the same elements without styles, so the difference from it is each library's cost.
- Only the Vite tables include file reads, bundling, and minification. Those builds write no source maps, as Vite does by default.
- Both Vite plugins deliver one stylesheet per build. Zyzz's passes through Vite's CSS pipeline, and StyleX's appends its rules to an emitted stylesheet.

Tables show the median of the process medians, with their range. Compare lanes only within one run on one idle machine.
