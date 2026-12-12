# Hello page

**Kind:** feature
**Problem:** The example app has no start page: a visitor sees a blank screen.
**Goal:** A start page that greets the visitor by name, with a test.
**Approach:** One static page and one small function that builds the greeting; two tickets, then a review round.
**Now:** ticket 02, the page
**Next:** fix the open comment of review round 1

This is an example feature: it shows the note formats Lynceus reads (Workflow F12–F14). Its repo `example` is not a real folder, so no session can start for it. Read it, then delete `Plans/example/` when you no longer need it.

## Decisions

- 2026-12-01 The greeting is built by one pure function — why: a test can check it without a browser.
- 2026-12-02 No name given: the page says "Hello, friend" — why: the page must never show an empty name.

## Open questions

- ~~Does the page need a language switch?~~ Answered 2026-12-02: no, English only for now.
- Should the page remember the name for the next visit?

## Tasks

- [ ] #me Look at the page in a browser after ticket 02 — ctx: a check by eye, not a ticket (F13)
