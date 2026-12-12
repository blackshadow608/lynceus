# 02 — Start page

**Status:** ready-for-agent
**Blocked by:** 01
**Repo:** example
**Model:** sonnet
**Effort:** medium

owner #ai

Spec: [[Plans/example/hello-page/spec]]

## What to build

`index.html` reads `?name=` from the address, calls `greeting` (ticket 01) and shows the text in an `<h1>`.

## Done when

- [ ] `index.html?name=Ann` shows `Hello, Ann!`
- [ ] `index.html` with no name shows `Hello, friend!`
- [ ] the tests pass
