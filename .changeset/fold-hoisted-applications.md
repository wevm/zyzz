---
'zyzz': patch
---

Folded style applications and `cx` calls inside function declarations and classes to plain class strings in production graph compiles, when no import cycle can call them before their definitions initialize. Definitions that nothing else reads, and their runtime import, leave the output.
