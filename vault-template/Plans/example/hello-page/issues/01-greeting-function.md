# 01 — Greeting function

**Status:** done
**Blocked by:** none
**Repo:** example
**Model:** sonnet
**Effort:** low

owner #ai

Spec: [[Plans/example/hello-page/spec]]

## What to build

A pure function `greeting(name)` in `src/greeting.js`: `Hello, <name>!`, or `Hello, friend!` when the name is empty or only spaces.

## Done when

- [x] `greeting('Ann')` is `Hello, Ann!`
- [x] `greeting('')` and `greeting('  ')` are `Hello, friend!`
- [x] the tests pass

## Result

Commit `1a2b3c4` (example): `src/greeting.js` and `test/greeting.test.js`, 3 tests green.
