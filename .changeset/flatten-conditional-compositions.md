---
'zyzz': patch
---

Fixed nested `cx` calls such as `cx(cx(a(), on && b()), c())`, whose compiled code read definitions that the output no longer declared.
