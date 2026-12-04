---
'zyzz': patch
---

A graph that compiles several modules together names each module's shared declaration units as the compile of that module's import closure alone does. A unit borrows the name of the first visible owner by module identity, so an unrelated module that registered an equal body earlier no longer hides a dependency's name, and the names no longer depend on the order modules compiled in.
