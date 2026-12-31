---
'zyzz': patch
---

Folded `cx` calls that combine one `variants` application with styles into plain props, which drops the runtime helper and the variant's callable. Conditional rules, such as variant choices, now share classes between styles that never combine.
