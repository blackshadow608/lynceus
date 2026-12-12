# Review round 1 — Hello page

**Round:** 1
**Date:** 2026-12-03
**Repo:** example

## Comments

- [x] src/greeting.js:3: a name with spaces around it keeps the spaces (`Hello,  Ann !`); trim the name first. ✅ 2026-12-03
  - result: commit `5d6e7f8` (example): the name is trimmed; test added.
- [ ] test/greeting.test.js: no test for a name that is only one letter; add one (`greeting('A')` is `Hello, A!`).
