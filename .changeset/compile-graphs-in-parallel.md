---
'zyzz': patch
---

Improved compile times. The native compiler parses and transforms the modules of a graph on several threads, the Vite plugin finds imports natively, builds without source maps skip them, development rebuilds exchange only the modules that changed with the native compiler, `zyzz/compiler` loads from one file in a tenth of the time, and the Linux x64 addon keeps the code of short processes together.
