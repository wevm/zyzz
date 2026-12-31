---
'zyzz': patch
---

Changed Vite builds to deliver the rules of every module in one stylesheet, which follows imported CSS in the same file. Modules share equal rules there, sorted by property. Shared classes in Vite, CLI, and unplugin builds take names from their declarations, such as `zcred` for `color: red`.
