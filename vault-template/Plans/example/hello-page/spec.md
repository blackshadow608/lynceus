# Hello page — spec

Feature note with the decisions: [[Plans/example/hello-page]].

## Problem

A visitor of the example app sees a blank screen.

## Solution

- A function `greeting(name)` returns `Hello, <name>!`, or `Hello, friend!` for an empty name.
- The start page `index.html` reads `?name=` from the address and shows the greeting.

## User stories

1. As a visitor, I want to see my name on the start page, so that I know the app works.
2. As a visitor with no name in the address, I want a friendly greeting, so that the page is never empty.

## Testing decisions

- `greeting` is tested as a pure function: a name, an empty name, a name with spaces.
- The page is checked by eye in a browser (a `#me` task in the feature note).

## Out of scope

- A language switch, a saved name.
