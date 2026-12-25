# Claude routing

`src/pick.mjs` owns local stage defaults and cached task/ticket picks. The board and MCP use the same stage recommendations. Select your own setting in the form to inherit the local CLI configuration.

`claudeStageChoice(step)` returns a fresh `{ model, effort }` pair:

| Step | Model | Effort |
| --- | --- | --- |
| `plan` | `opus` | `high` |
| `ticket_review` | `opus` | `high` |
| `review` | `opus` | `high` |
| `monitor` | `sonnet` | `medium` |
| `deliver` | `sonnet` | `high` |
| `cleanup` | `sonnet` | `medium` |

Other steps return `null`. This helper reads no ticket and starts no Claude call.
By default it respects `workflow.json` `run.models`. The optional second argument
`{ models, efforts }` lets the driver supply the currently available options.
If the exact default pair is unavailable it returns `null`, leaving the driver's
existing configured fallback in charge. It never silently substitutes another model.
Apply defaults after explicit user choices; partial overrides retain the explicit
field. The helper does not change note or form choices itself.

For tasks and tickets, `runOf` and `runNow` retain their existing precedence:
valid explicit note fields, then a cached pick, then `run.default`. Both explicit
fields skip the picker entirely; a partial override fills only its missing field
from the pick or default. Other providers bypass Claude picking.

The picker rubric prefers Sonnet medium for normal scoped work, including tests
and reading code; Sonnet high for complex bounded work; and Opus high for
cross-cutting concurrency, data integrity, migration or release risks. Haiku low
is limited to trivial mechanical edits with an exact target and enough context
to verify them. Tests, a new module, or task length alone do not require Opus.
Research follows the same risk distinctions while remaining read-only.

Automatic candidate models are the intersection of `run.models` and the Claude
Code aliases `haiku`, `sonnet`, `opus`. An absent list enables those three; an
empty list or one containing no supported alias disables the picker. Fable and
dated API model IDs are never selected automatically. Explicit note settings,
configured picker model and `run.default` remain user overrides.

There is no extra classifier or paid stage call. A task's pick still uses the
configured picker through `askJson` with the existing $0.10 budget, timeout,
shared queue, in-flight deduplication and failure backoff. Prompt version 4
invalidates earlier cached rubric answers once per distinct task/configuration.
The response must use an allowed model and low, medium, high or xhigh effort.
Automatic Haiku launches omit the effort flag because Haiku 4.5 does not advertise that control. Use aliases to follow the local [Claude Code model configuration](https://code.claude.com/docs/en/model-config). Account availability and resolved versions vary.

Run the isolated tests with `node --test test/claude-pick.test.mjs`. They use a
temporary CLI stub and scratch SQLite data, with no paid calls or live services.

Use **Check dependencies** to compare configured aliases, default effort and stage choices with Claude Code's initialization response. No user message is submitted. Missing catalog metadata leaves support unverified. These checks do not prove that a paid turn will succeed.
