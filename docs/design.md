# Design

The shared visual language of the page. `public/style.css` owns it: colour tokens, type scale, spacing
rhythm, buttons, badges, cards, forms, focus, dialogs (the drawer) and tables. A later stylesheet (board,
feature detail) loads after `style.css` and reuses these tokens; it never redefines one or repeats a rule
this file already states. The variable names below are fixed: a value may change, the name does not
(`docs/decisions.md`).

## Tokens

Dark is the `prefers-color-scheme: dark` block; light is `:root`. Both keep the same names.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--page` | `#f5f5fa` | `#101218` | page canvas |
| `--surface` | `#ffffff` | `#171a22` | cards, drawer, raised blocks |
| `--raised` | `#ffffff` | `#232838` | buttons, the active tab, a notch above the surface |
| `--ink` | `#14151e` | `#edeef2` | titles, body text |
| `--meta` | `#5c6278` | `#9aa1b0` | secondary text: dates, counts, captions |
| `--line` | `#e2e1ee` | `#272c38` | hairline dividers |
| `--line-strong` | `#c7c6da` | `#3a4150` | input and button borders |
| `--wash` | a faint ink tint | a faint white tint | hover background on a row or tab |
| `--track` | `#e2e1ee` | `#2b303c` | the empty part of a meter or progress strip |
| `--blue` | `#6653d9` | `#6653d9` | the one solid primary: a primary button, the current stage, a focus ring. White text on it always (`--on-blue`) |
| `--link` | `#4f3dbd` | `#a99aff` | the accent: links, the "doing / review" badge, a stage word. Periwinkle in dark; a darker shade of the same hue in light, so it still passes 4.5:1 on white |
| `--blue-bg` | `#ece8fb` | `#1d1838` | the tint behind an accent badge |
| `--amber` / `--on-amber` / `--amber-bg` | `#f5ac0f` / `#1a1406` / `#fff5da` | `#f5b42a` / `#1a1406` / `#2b2210` | "needs you" |
| `--good` / `--good-bg` | `#108a2a` / `#e3f4e6` | `#4fc45f` / `#13291a` | "done" |
| `--red` | `#d33a3b` | `#f06a6b` | "stalled" / a failed check |
| `--grey-bg` | `#ecebf3` | `#1d2129` | a neutral chip or "blocked / cancelled" badge |
| `--shadow` / `--scrim` | | | card shadow; the drawer's backdrop |
| `--sans` / `--mono` | | | system sans; the monospace stack for code, ids and the terminal screen |

Checked pairs (WCAG contrast ratio, text over its usual background): dark `--ink`/`--page` 16.2:1, dark
`--meta`/`--surface` 6.7:1, dark `--link`/`--surface` 7.3:1, dark white-on-`--blue` 5.5:1, light `--ink`/`--page`
16.7:1, light `--meta`/`--page` 5.6:1, light `--link`/`--page` 7.1:1, light white-on-`--blue` 5.5:1, light
`--link`-on-`--blue-bg` 6.4:1, dark `--link`-on-`--blue-bg` 6.7:1. All clear 4.5:1 (normal text); `--line` /
`--line-strong` stay subtle hairlines, not a contrast-bearing boundary, same as before this pass.

A rule never carries colour alone: a state is a word in a `.badge`, never a dot or a background by itself.

## Type

- `h1` 27px / weight 650, tight tracking (`-0.02em`) — the one page title.
- `h2` 16px / weight 650, tight tracking (`-0.01em`) — a section head. Same weight and tracking family as
  `h1`, smaller size: a page has exactly one title and several section heads.
- Body 14px / 1.55.
- `.meta` 12px — secondary text (dates, counts, a session's model, a captured-at line).
- `.label` 11px, uppercase, bold — the rarer eyebrow caption above a list ("What the fix did", "An agent
  task needs…"). Smaller and louder than `.meta` on purpose: it introduces a block, `.meta` sits inside one.
- `.mono` / `code` / `pre` 0.86em of whatever it sits in — ids, commit hashes, the replayed terminal screen.

No new chip, uppercase word or gradient beyond what already exists; the brand mark's gradient and the
board's own tags are nav/board layout, owned elsewhere, and keep their current look.

## Spacing

An 8px rhythm: 8 / 12 / 16 / 24 for padding and gaps in anything touched by this pass (a button's own
padding, a card's padding, the gap between a dialog's buttons). Rows, grids and a few older numbers inside
the board and feature header predate this and are not this pass's job to re-flow (`CLAUDE.md`: own the
foundations, not the board or feature detail layout) — leave their own spacing as it is unless a token
change already moves it for free.

## Controls

- **Buttons** (`.btn`): 8px corner, 1px `--line-strong` border, `--raised` background. `.primary` is solid
  `--blue` with white text — the one filled action per view. `.on` is a pressed/active toggle. `.small` for
  a denser row. `:disabled` dims, pointer-events off.
- **Badges** (`.badge`): a word in a box, 6px corner. One class per state (`.b-needs-me`, `.b-doing`,
  `.b-done`, `.b-blocked`, `.b-failed`, `.b-stalled`, `.b-live`…) — add a new state by adding a class here,
  never an inline colour.
- **Cards** (`.card`): 12px corner, 1px `--line` border. A tint (`.blue`, `.amber`, `.red`) adds a 3px
  inset stripe on the left and a faint background wash — never the badge colours alone, so the card still
  reads in print or for a colour-blind viewer from the stripe's position and the badge word inside it.
- **Forms** (`.form`, `input`, `textarea`, `select`): 8px corner, `--line-strong` border, the same focus
  ring as everything else.
- **Focus**: one rule, `:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }`, plus a
  matching `box-shadow` ring on text inputs. Every interactive element inherits it; no control overrides it
  with a lighter or missing ring.

## Dialogs (the drawer)

One sliding panel, `#drawer` (right edge, `min(700px, 94vw)`, a `--scrim` backdrop), is every "dialog" in
the app: the start-session form, "Answer the agent", Stop's second click, estimate, a ticket or round's
detail. `.drawer-head` / `#drawer-title` / `#drawer-meta` / `#drawer-body` are the fixed regions; a caller
fills them and does not invent a second overlay pattern. At narrow widths it already fills the screen
(`94vw`); nothing further is needed there.

## Tables

`.ptable` (plain rows, 1px bottom borders) backs every plain data table, including the usage-tokens table
on the Sessions/usage panel. Below 620px `.usage-tokens` switches to a fixed layout and lets its cells wrap
instead of overflowing sideways — the pattern for any future narrow table: fixed layout, `overflow-wrap:
anywhere`, smaller `font-size`, not a horizontal scrollbar.

## Secondary screens

Tasks, Queue, Rules, Plugins and Sessions are built entirely from the pieces above (`.row`, `.card`,
`.badge`, `.bulkbar`, `.tp-group`, `.health-report`, `.plugin-tasks`, `.usage*`) plus the drawer for detail
and forms. They already carry their own narrow-width rules in this file (800px: two-column grids collapse
to one; 620px: the top bar and usage meters wrap; 560px: a plugin task row wraps its actions onto their own
line). A new secondary screen reuses the same classes and breakpoints rather than adding a new one.

## Out of scope here

`index.html`, the board (`.frow`, `.stages`, the board's own tags) and the feature detail layout (the
reader grid, the ticket map, the feature toolbar's "More" menu) are owned elsewhere; this pass only changes
the tokens, type and control rules they already draw their colours and look from.
