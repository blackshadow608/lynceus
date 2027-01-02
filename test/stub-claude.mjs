#!/usr/bin/env node
// Fake `claude` for tests of session start and the queue. No real session, no cost.
//   claude --bg --name <name> -- <prompt>           records a session, prints its short id like the real CLI
//   claude agents --json --all                      lists them: busy for 2.5 s, then idle
//   claude stop <id>                                ends a session: it is listed as stopped from then on
//   claude logs <id>                                the screen of a session: a waiting (blocked) one shows a question with
//                                                   three numbered choices, any other one its last line.
//                                                   With a file <STUB_STATE>.nologs the call fails: a session with no screen.
//   claude attach <id>                              in a terminal: the same screen; the keys it gets are added to
//                                                   <STUB_STATE>.keys, and after the first one it draws a spinner until it is
//                                                   ended (SIGTERM, or its terminal closed). The session state does not change.
// When a session turns idle the stub "does the work" in the vault at LYNCEUS_VAULT:
// a ticket prompt (`Ticket file: <path>`) gets `**Status:** done`, a `/next-ai-task <text>`
// prompt, a `Do this task from the note <path>:` prompt, or a review fix prompt (`Comment: <text>`),
// gets its line ticked.
// In a git folder the session also makes one commit, like a real task.
// A review prompt (`Review the work done for "<title>"`) writes the next `round-N.md` in the reviews folder it names, with
// one open comment; a ticket review (`Review the tickets of "<title>"`) writes a `**Kind:** tickets` round with none. Neither commits.
// A research prompt (`Research only, before the build. Item: <text>` + `Note: <path>`) builds and commits
// nothing: under the item (task, comment) or in the ticket's `## Research` section it writes one
// `finding:` line and two `question:` lines, and turns `research: first` into `research: done`.
// An item with "simple" in its text gets no question. A session that asked is listed as blocked,
// like a real one whose last reply asks something.
//   STUB_FAIL=<n>   the n-th session does nothing: how a session that stops to ask looks
//   STUB_WAIT_DONE=<n>  the n-th session does its work (the item is done) but its last reply asks something,
//                   so the list shows it as blocked: how a finished session that "waits for you" looks
//   STUB_BLOCK=<n>  the n-th session writes a `blocked:` sub-line and does not tick
//   STUB_DIRTY=<n>  the n-th session ticks its task but leaves an uncommitted file (so does a ticket with "stub: leave uncommitted")
//   STUB_CHECK_FAIL=<n>  the n-th session ends its reply with a failed-validation signal and a stage signal
//   STUB_CHECK_PASS=<n>  the n-th session ends its reply with a passing-validation signal
//   STUB_WORKTREE=1 every session commits in its own git worktree, on its own branch
//   STUB_WORKTREE=2 the same, but like a real agent it leaves two branch names: the one the
//                   worktree was made with (no commit) and one it named itself (the commit)
//   STUB_FOREIGN=1  the n-th session (STUB_NOCOMMIT=<n>) is not alone: another session, not
//                   listed, commits on its own branch in another worktree of the same repo
//   STUB_NOCOMMIT=<n>  the n-th session ticks its task and makes no commit
//   STUB_DIVERGE=clean|conflict  with STUB_WORKTREE: the work branch of the folder also gets a commit
//                   while the session works, so the queue cannot fast-forward and pauses with a merge
//                   button. `clean`: another file. `conflict`: the same file, other content.
// With LYNCEUS_SESSIONS set, each session also writes a small log there, so the tool can
// list it like a real session: the prompt, then a last message when its turn ends.
//   claude -p ... --json-schema <s>                 a feature summary: the plan file comes on stdin, after
//                                                   its "Headings:" list. Answers after 1.5 s with one line
//                                                   per heading; line 5 names a heading that is not there.
//                                                   Each call's flags are added to <STUB_STATE>.p.log.
//   STUB_SUMMARY_FAIL=1  every summary fails
//   claude -p ... --json-schema <s with "effort">   a model pick for a task: the task text comes on stdin.
//                                                   "typo" in it → haiku / low, "design" → opus / high,
//                                                   else sonnet / medium. Also in <STUB_STATE>.p.log.
//   STUB_PICK_FAIL=1     every pick fails
//   claude -p ... --json-schema <s with "similar">  "Check with AI": the prompt on stdin (kept in <STUB_STATE>.check.txt).
//                                                   Line "Do this: <words>" (+ "(<my last note>)" on a try again), the last
//                                                   note and the first repo of the lists, items that share a word of 5+ letters.
//                                                   "bogus" in the words → a note, a repo and an item number not in the lists.
//   STUB_WORDING_FAIL=1  every check fails
//   claude -p ... --json-schema <s with "lines">    "What is it doing?": the digest of a session on stdin, 3 lines back.
//   STUB_DOING_FAIL=1    every such answer fails
// A session whose name has "slow" writes one tool call line to its log at every `claude agents` call
// (Edit, Bash, Read, then Agent: its next 2 calls go to the subagent's log, then Grep ...).
// `--model` and `--effort` of a `--bg` start are kept with the session, and the model is in its log.
//   claude [<command>] --help                      the help text doctor reads; STUB_NO_HELP=<command> = that command is unknown,
//                                                   STUB_HELP_BARE_AGENTS=1 = `agents` help has no --json
// Test helpers, not commands of the real CLI:
//   claude stub-session --name <n> --cwd <dir> [--kind terminal] [--busy-ms <ms>] [--asks]
//                   adds a session that was not started by the tool (a driver, a terminal session): busy for <ms>
//                   (default an hour), then idle, or blocked with --asks (a question on its screen). It does no work.
//                   `kind` is what `claude agents` lists (default background). Prints its id.
//   claude stub-tool <id> <tool name> [--input <json>] [--open]
//                   writes one tool call of the session to its log; without --open its result follows at once.
//                   E.g. an open `mcp__lynceus__wait` call (a driver that waits) or a `mcp__lynceus__do` call.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const file = process.env.STUB_STATE;
const args = process.argv.slice(2);
// Help text for `npm run doctor` (src/doctor.mjs): the words of the real CLI. STUB_NO_HELP=<command> makes that command unknown.
if (args.includes('--help')) {
  const cmd = args[0] === '--help' ? '' : args[0];
  if (cmd && cmd === process.env.STUB_NO_HELP) { console.error(`error: unknown command '${cmd}'`); process.exit(1); }
  const text = {
    '': 'Usage: claude [options] [command]\n  --bg, --background   Start the session in the background\n',
    agents: 'Usage: claude agents [options]\n  --all\n  --json   Print active sessions\n',
    stop: 'Usage: claude stop <id>\n', logs: 'Usage: claude logs <id|name>\n', attach: 'Usage: claude attach <id|name>\n',
  }[cmd];
  if (text === undefined) { console.error(`error: unknown command '${cmd}'`); process.exit(1); }
  process.stdout.write(process.env.STUB_HELP_BARE_AGENTS && cmd === 'agents' ? 'Usage: claude agents [options]\n' : text);
  process.exit(0);
}
// `--version` and `auth status --json`: the readiness checks of src/preflight.mjs (docs/sessions.md "Provider
// readiness before a session starts"), which `launch()` now runs before every session start, including through
// this stub. `STUB_AUTH=logout` fails the sign-in row; unset or any other value passes it, like a signed-in machine.
if (args[0] === '--version') { console.log('1.2.3 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status' && args.includes('--json')) {
  console.log(JSON.stringify({ loggedIn: process.env.STUB_AUTH !== 'logout' }));
  process.exit(0);
}
// One stub process at a time reads and writes the state file: the queue, the agent list poll and a start may run at once,
// and an unlocked read of a half-written file made `claude agents --json` print no JSON. A lock older than 10 s is left over.
if (file && (args.includes('--bg') || ['agents', 'stop', 'stub-session'].includes(args[0]))) {
  const lock = `${file}.lock`;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmSync(lock, { recursive: true, force: true }); } catch { /* gone meanwhile */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  process.on('exit', () => fs.rmSync(lock, { recursive: true, force: true }));
}
const sessions = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
const BUSY_MS = 2500;
// A session whose name has "slow" stays busy for an hour: how a session that works looks.
const asks = (s, n) => s.asked || [process.env.STUB_FAIL, process.env.STUB_WAIT_DONE].some((v) => n + 1 === Number(v));
const busy = (s) => Date.now() - s.start < (s.busyMs ?? (/slow/.test(s.name) ? 3_600_000 : BUSY_MS));

function notes(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) notes(path.join(dir, e.name), out);
    else if (e.name.endsWith('.md')) out.push(path.join(dir, e.name));
  }
  return out;
}

function research(s, item, note) {
  const questions = /simple/i.test(item) ? [] : ['Should it keep the old behaviour as an option?', 'Which page shows the new state first?'];
  const lines = fs.readFileSync(note, 'utf8').split('\n');
  const i = lines.findIndex((l) => /^\s*- \[[ /]\]/.test(l) && l.includes(item));
  const found = ['finding: the code for this is in src/model.mjs', ...questions.map((q) => `question: ${q}`)];
  if (i >= 0) {
    const pad = lines[i].match(/^\s*/)[0] + '  ';
    let end = i + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
    for (let n = i + 1; n < end; n++) lines[n] = lines[n].replace(/research: first\s*$/, 'research: done');
    lines.splice(end, 0, ...found.map((x) => `${pad}- ${x}`));
  } else {
    const k = lines.findIndex((l) => /^\*\*Research:\*\* first/.test(l));
    if (k < 0) return;
    lines[k] = '**Research:** done';
    lines.push('', '## Research', '', ...found.map((x) => `- ${x}`), '');
  }
  fs.writeFileSync(note, lines.join('\n'));
  s.asked = questions.length > 0;
}

// A review session (`prompts.review`, `prompts.ticketReview`) writes the next round file and changes no code: a code review
// one open comment, a tickets review none. The number is the next free one at the time of the write, as the prompt says.
function reviewRound(s) {
  const dir = s.prompt.match(/^Write the result as one new file in (.+), named round-N\.md/m)?.[1];
  if (!dir) return;
  const title = s.prompt.match(/^Review the (?:work done for|tickets of) "(.+?)"/)[1];
  const tickets = /^Review the tickets of/.test(s.prompt);
  let repo = path.basename(s.cwd);
  try { repo = path.basename(path.dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: s.cwd, encoding: 'utf8' }).trim())); } catch { /* not git */ }
  fs.mkdirSync(dir, { recursive: true });
  let n = Number(s.prompt.match(/\(it is (\d+) now\)/)?.[1] || 1);
  while (fs.existsSync(path.join(dir, `round-${n}.md`))) n++;
  const comments = tickets ? 'The stub found nothing.\n' : '- [ ] Stub review: add a test for the new work file\n';
  fs.writeFileSync(path.join(dir, `round-${n}.md`), `# Review round ${n} — ${tickets ? 'tickets of ' : ''}${title}\n\n**Round:** ${n}\n**Date:** ${new Date().toLocaleDateString('en-CA')}\n${tickets ? '**Kind:** tickets\n' : ''}**Repo:** ${repo}\n${s.prompt.match(/^\*\*Code state:\*\* .+$/m)?.[0] || ''}\n\n## Comments\n\n${comments}`);
}

function work(s, n) {
  const { prompt, cwd } = s;
  const is = (name) => n + 1 === Number(process.env[name]);
  if (/^Review the (work done for|tickets of) "/.test(prompt)) return reviewRound(s);
  const item = prompt.match(/^Research only, before the build\. Item: (.+)$/m)?.[1];
  if (item) return research(s, item, prompt.match(/^Note: (.+)$/m)[1]);
  // A whole review round in one session: tick every listed comment, except the 2nd when STUB_ROUND_BLOCK=1.
  const round = prompt.match(/in this one session.*Round file: (.+)$/m)?.[1];
  if (round) {
    const wanted = [...prompt.matchAll(/^\d+\. (.+)$/gm)].map((m) => m[1]);
    const lines = fs.readFileSync(round, 'utf8').split('\n');
    wanted.forEach((text, k) => {
      const i = lines.findIndex((l) => /^\s*- \[[ /]\]/.test(l) && l.includes(text));
      if (i < 0) return;
      if (k === 1 && process.env.STUB_ROUND_BLOCK) lines.splice(i + 1, 0, '  - blocked: needs a decision from you');
      else { lines[i] = `${lines[i].replace(/- \[[ /]\]/, '- [x]')} ✅ ${new Date().toLocaleDateString('en-CA')}`; lines.splice(i + 1, 0, '  - result: fixed by the stub'); }
    });
    fs.writeFileSync(round, lines.join('\n'));
  }
  const ticket = prompt.match(/Ticket file: (.+)$/m)?.[1];
  if (ticket) fs.writeFileSync(ticket, fs.readFileSync(ticket, 'utf8').replace(/^\*\*Status:\*\*.*$/m, '**Status:** done'));
  const match = prompt.match(/^\/next-ai-task (.+)$/m)?.[1] || prompt.match(/^Do this task from the note .+:\n\n(.+)$/m)?.[1] || prompt.match(/^Comment: (.+)$/m)?.[1];
  for (const note of match ? notes(process.env.LYNCEUS_VAULT) : []) {
    const lines = fs.readFileSync(note, 'utf8').split('\n');
    const i = lines.findIndex((l) => /^\s*- \[[ /]\]/.test(l) && l.includes(match));
    if (i < 0) continue;
    if (is('STUB_BLOCK')) lines.splice(i + 1, 0, '  - blocked: needs something that is not built yet');
    else lines[i] = `${lines[i].replace(/- \[[ /]\]/, '- [x]')} ✅ ${new Date().toLocaleDateString('en-CA')}`;
    fs.writeFileSync(note, lines.join('\n'));
    break;
  }
  // Files and commits only in a scratch projects folder (LYNCEUS_PROJECTS), never in a real repo.
  const scratch = process.env.LYNCEUS_PROJECTS;
  if (!scratch || !path.resolve(cwd).startsWith(path.resolve(scratch) + path.sep)) return;
  if (is('STUB_BLOCK') || !fs.existsSync(path.join(cwd, '.git'))) return;
  if (process.env.STUB_FOREIGN) {
    const other = `${cwd}-other-${s.id.slice(0, 8)}`;
    execFileSync('git', ['worktree', 'add', '-q', '-b', `other-${s.id.slice(0, 8)}`, other, 'HEAD'], { cwd });
    fs.writeFileSync(path.join(other, 'other.txt'), 'another session\n');
    execFileSync('git', ['add', '-A'], { cwd: other });
    execFileSync('git', ['-c', 'user.name=stub', '-c', 'user.email=stub@test', 'commit', '-qm', 'other session work'], { cwd: other });
  }
  if (is('STUB_NOCOMMIT')) return;
  if (process.env.STUB_WORKTREE) {
    const tree = `${cwd}-wt-${s.id.slice(0, 8)}`;
    execFileSync('git', ['worktree', 'add', '-q', '-b', `stub-${s.id.slice(0, 8)}`, tree, 'HEAD'], { cwd });
    if (process.env.STUB_WORKTREE === '2') execFileSync('git', ['checkout', '-q', '-b', `me-stub-${s.id.slice(0, 8)}`], { cwd: tree });
    fs.writeFileSync(path.join(tree, `work-${n + 1}.txt`), `session ${s.id}\n`);
    if (process.env.STUB_DIVERGE === 'conflict') fs.writeFileSync(path.join(tree, 'shared.txt'), 'from the session branch\n');
    execFileSync('git', ['add', '-A'], { cwd: tree });
    execFileSync('git', ['-c', 'user.name=stub', '-c', 'user.email=stub@test', 'commit', '-qm', `stub work ${n + 1}`], { cwd: tree });
    if (process.env.STUB_DIVERGE) {
      fs.writeFileSync(path.join(cwd, process.env.STUB_DIVERGE === 'conflict' ? 'shared.txt' : `meanwhile-${n + 1}.txt`), 'from the work branch\n');
      execFileSync('git', ['add', '-A'], { cwd });
      execFileSync('git', ['-c', 'user.name=stub', '-c', 'user.email=stub@test', 'commit', '-qm', `meanwhile ${n + 1}`], { cwd });
    }
    // The log of a real session names the folder and the branch it worked in.
    s.tree = tree;
    s.gitBranch = process.env.STUB_WORKTREE === '2' ? `me-stub-${s.id.slice(0, 8)}` : `stub-${s.id.slice(0, 8)}`;
    return;
  }
  fs.writeFileSync(path.join(cwd, `work-${n + 1}.txt`), `session ${s.id}\n`);
  // A ticket whose text says "stub: leave uncommitted" is ticked, and its file is left uncommitted (as STUB_DIRTY).
  if (is('STUB_DIRTY') || (ticket && /stub: leave uncommitted/.test(fs.readFileSync(ticket, 'utf8')))) return;
  execFileSync('git', ['add', '-A'], { cwd });
  execFileSync('git', ['-c', 'user.name=stub', '-c', 'user.email=stub@test', 'commit', '-qm', `stub work ${n + 1}`], { cwd });
}

// claude -p "/usage": the lines of the real command. STUB_USAGE=<session %> sets the session percent, STUB_MODEL_WEEK_PCT=<%>
// the model-week percent (default 40: under 100, so no meter is full; 100 fills it), STUB_USAGE_FAIL=1 fails.
if (args.includes('-p') && args[args.indexOf('-p') + 1] === '/usage') {
  const t = (h) => new Date(Date.now() + h * 3600_000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Europe/Madrid' }).replace(',', '').replace(/(\d+) (\d+:\d+)/, '$1 at $2').replace(/ (AM|PM)/, (m, x) => x.toLowerCase());
  const result = process.env.STUB_USAGE_FAIL ? 'Unknown command' : `Current session: ${process.env.STUB_USAGE || 36}% used · resets ${t(3)} (Europe/Madrid)\nCurrent week (all models): 62% used · resets ${t(50)} (Europe/Madrid)\nCurrent week (Fable): ${process.env.STUB_MODEL_WEEK_PCT || 40}% used · resets ${t(50)} (Europe/Madrid)`;
  console.log(JSON.stringify({ type: 'result', is_error: !!process.env.STUB_USAGE_FAIL, num_turns: 0, total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, result }));
  process.exit(0);
}

// "Check with AI": the prompt comes on stdin and is kept in <STUB_STATE>.check.txt (the last one).
if (args.includes('-p') && args[args.indexOf('--json-schema') + 1]?.includes('"similar"')) {
  fs.appendFileSync(`${file}.p.log`, JSON.stringify(args.filter((a) => a.length < 80)) + '\n');
  const text = fs.readFileSync(0, 'utf8');
  fs.writeFileSync(`${file}.check.txt`, text);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  const field = (name) => text.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1] || '';
  const words = field('Task words'), owner = field('Owner'), mode = field('Mode');
  const notes = [...text.matchAll(/^- (\S.*?) — /gm)].map((m) => m[1]);
  const repos = field('Repo folders').split(', ').filter((r) => r && r !== '(none)');
  const items = [...text.matchAll(/^(\d+)\. (.+) — .+$/gm)].map((m) => ({ n: Number(m[1]), text: m[2].toLowerCase() }));
  const myNote = [...text.matchAll(/^ {2}My note: (.+)$/gm)].at(-1)?.[1];
  const tries = [...text.matchAll(/^Answer \d+:/gm)].length;
  const long = words.toLowerCase().split(/\W+/).filter((w) => w.length > 4);
  const near = items.filter((i) => long.some((w) => i.text.includes(w))).slice(0, 2);
  const bogus = /bogus/i.test(words);
  const answer = mode === 'words' ? { line: `Do this: ${words}${myNote ? ` (${myNote})` : ''}`, doneWhen: '', note: '', repo: '', why: '', similar: [] } : {
    line: `Do this: ${words}${myNote ? ` (${myNote})` : ''}`,
    doneWhen: owner === 'ai' ? `stub: a check shows "${words.slice(0, 40)}" works` : '',
    note: bogus ? 'Plans/nowhere/no-such-note.md' : notes.at(-1) || '',
    repo: bogus ? 'no-such-repo' : repos[0] || 'none',
    why: `stub answer ${tries + 1}: the last note in the list`,
    similar: bogus ? [{ n: 9999, why: 'a number that is not in the list' }] : (near.length ? near : items.slice(0, 1)).map((i) => ({ n: i.n, why: 'stub: shares a word' })),
  };
  console.log(JSON.stringify(process.env.STUB_WORDING_FAIL
    ? { type: 'result', subtype: 'success', is_error: true, result: 'stub: the check failed' }
    : { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: answer }));
  process.exit(0);
}

if (args.includes('-p') && args[args.indexOf('--json-schema') + 1]?.includes('"effort"')) {
  fs.appendFileSync(`${file}.p.log`, JSON.stringify(args.filter((a) => a.length < 80)) + '\n');
  const text = fs.readFileSync(0, 'utf8');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  const [model, effort] = /typo/i.test(text) ? ['haiku', 'low'] : /design/i.test(text) ? ['opus', 'high'] : ['sonnet', 'medium'];
  console.log(JSON.stringify(process.env.STUB_PICK_FAIL
    ? { type: 'result', subtype: 'success', is_error: true, result: 'stub: the pick failed' }
    : { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { model, effort, why: `stub pick for: ${text.split('\n')[0].slice(0, 40)}` } }));
  process.exit(0);
}

// "What is it doing?": the digest of a session comes on stdin; three lines come back.
if (args.includes('-p') && args[args.indexOf('--json-schema') + 1]?.includes('"lines"')) {
  fs.appendFileSync(`${file}.p.log`, JSON.stringify(args.filter((a) => a.length < 80)) + '\n');
  const text = fs.readFileSync(0, 'utf8');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  const calls = text.split('\n').filter((l) => l.startsWith('- ')), now = calls.at(-1)?.slice(2) || 'nothing yet';
  console.log(JSON.stringify(process.env.STUB_DOING_FAIL
    ? { type: 'result', subtype: 'success', is_error: true, result: 'stub: the summary failed' }
    : { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { lines: ['It was asked to do a task from a note.', `It made ${calls.length} tool calls so far.`, `Now: ${now}.`] } }));
  process.exit(0);
}

if (args.includes('-p')) {
  fs.appendFileSync(`${file}.p.log`, JSON.stringify(args.filter((a) => a.length < 80)) + '\n');
  const heads = fs.readFileSync(0, 'utf8').split('\n\n')[0].split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  const at = (i) => heads[(i + 1) % heads.length] || '';
  const summary = [0, 1, 2, 3].map((i) => ({ text: `Stub line ${i + 1} about ${at(i) || 'the top'}.`, section: at(i) }));
  summary.push({ text: 'Stub line 5 names a part that is not in the file.', section: 'No such part' });
  const plan = heads.slice(1, 4).map((h, i) => ({ id: `s${i + 1}`, label: `Step ${i + 1}: ${h}`.slice(0, 40), after: i ? [`s${i}`] : [], tickets: i ? [] : ['01'], done: false, section: h }));
  console.log(JSON.stringify(process.env.STUB_SUMMARY_FAIL
    ? { type: 'result', subtype: 'success', is_error: true, result: 'stub: the summary failed' }
    : { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { summary, plan } }));
  process.exit(0);
}

// One line of a session log, in the shape Claude Code writes.
const TOOLS = [
  ['Edit', (s) => ({ file_path: `${s.cwd}/src/queue.mjs`, old_string: 'a', new_string: 'b' })],
  ['Bash', () => ({ command: 'node --check src/queue.mjs' })],
  ['Read', (s) => ({ file_path: `${s.cwd}/src/model.mjs` })],
  ['Agent', () => ({ description: 'Check the tests', subagent_type: 'general-purpose', prompt: 'run them' })],
  ['Grep', () => ({ pattern: 'doingOf' })],
];
const sessionDir = (s) => path.join(process.env.LYNCEUS_SESSIONS, s.cwd.replace(/[^A-Za-z0-9]/g, '-'));
// One tool call as a log line. The Agent call starts a subagent: its next 2 calls go to its own log
// (<id>/subagents/agent-1.jsonl), then it is finished.
function toolLine(s) {
  if (!process.env.LYNCEUS_SESSIONS) return;
  const k = s.tools = (s.tools || 0) + 1;
  const sub = path.join(sessionDir(s), s.id, 'subagents');
  const inSub = s.subLeft > 0;
  const [name, input] = inSub ? TOOLS[k % 3] : TOOLS[(k - 1) % TOOLS.length];
  const line = { type: 'assistant', message: { role: 'assistant', id: `t${k}`, model: 'claude-stub', content: [{ type: 'tool_use', id: `tu${k}`, name, input: input(s) }], usage: { input_tokens: 1, output_tokens: 5 } }, timestamp: new Date().toISOString(), cwd: s.cwd, sessionId: s.id, uuid: randomUUID(), ...(inSub ? { isSidechain: true } : {}) };
  if (inSub) {
    fs.appendFileSync(path.join(sub, 'agent-1.jsonl'), JSON.stringify(line) + '\n');
    if (--s.subLeft === 0) fs.writeFileSync(path.join(sub, 'agent-1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Check the tests', finished: true }));
    return;
  }
  fs.mkdirSync(sessionDir(s), { recursive: true });
  fs.appendFileSync(path.join(sessionDir(s), `${s.id}.jsonl`), JSON.stringify(line) + '\n');
  if (name === 'Agent') {
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Check the tests', finished: false }));
    fs.writeFileSync(path.join(sub, 'agent-1.jsonl'), '');
    s.subLeft = 2;
  }
}

function log(s, type, text) {
  const dir = process.env.LYNCEUS_SESSIONS;
  if (!dir) return;
  const folder = path.join(dir, s.cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  const message = type === 'user' ? { role: 'user', content: text } : { role: 'assistant', id: `m${Date.now()}`, model: s.model || 'claude-stub', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 5 } };
  fs.appendFileSync(path.join(folder, `${s.id}.jsonl`), JSON.stringify({ type, message, timestamp: new Date().toISOString(), cwd: type === 'assistant' && s.tree ? s.tree : s.cwd, ...(type === 'assistant' && s.gitBranch ? { gitBranch: s.gitBranch } : {}), sessionId: s.id, uuid: randomUUID() }) + '\n');
}

if (args.includes('--bg')) {
  const id = randomUUID();
  const flag = (f) => (args.indexOf(f) >= 0 && args.indexOf(f) < args.indexOf('--') ? args[args.indexOf(f) + 1] : null);
  sessions.push({ id, name: args[args.indexOf('--name') + 1], start: Date.now(), prompt: args[args.indexOf('--') + 1], cwd: process.cwd(), worked: false, model: flag('--model'), effort: flag('--effort') });
  log(sessions.at(-1), 'user', sessions.at(-1).prompt);
  console.log(`backgrounded · ${id.slice(0, 8)} · ${args[args.indexOf('--name') + 1]}`);
} else if (args[0] === 'agents') {
  sessions.forEach((s, n) => {
    if (/slow/.test(s.name) && !s.stopped) toolLine(s);
    if (busy(s) || s.worked) return;
    s.worked = true;
    if (n + 1 !== Number(process.env.STUB_FAIL)) work(s, n);
    const signal = n + 1 === Number(process.env.STUB_CHECK_FAIL) ? '\n::signal {"type":"validation","result":"fail","text":"npm test: 2 of 14 tests failed (queue.test.mjs)"}\n::signal {"type":"stage","to":"review"}'
      : n + 1 === Number(process.env.STUB_CHECK_PASS) ? '\n::signal {"type":"validation","result":"pass","text":"npm test: 14 of 14 passed"}' : '';
    log(s, 'assistant', (n + 1 === Number(process.env.STUB_FAIL) ? 'I cannot go on: I need your answer first.' : s.asked ? 'Research done. I wrote 2 questions under the item. Please answer them.' : n + 1 === Number(process.env.STUB_WAIT_DONE) ? 'The task is done. Please check the branch and merge it.' : 'The task is done.') + signal);
  });
  console.log(JSON.stringify(sessions.map((s, n) => ({ id: s.id.slice(0, 8), sessionId: s.id, kind: s.kind || 'background', name: s.name, cwd: s.cwd, status: busy(s) && !s.stopped ? 'busy' : 'idle',
    // Like the real list: a session that stopped without doing its work is blocked, it needs the user.
    state: s.stopped ? 'stopped' : busy(s) ? 'working' : asks(s, n) ? 'blocked' : 'done' }))));
} else if (args[0] === 'stub-session') {
  const flag = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
  const id = randomUUID();
  const s = { id, name: flag('--name') || 'stub session', start: Date.now(), prompt: `Stub session ${flag('--name') || ''}`.trim(), cwd: flag('--cwd') || process.cwd(), worked: true, kind: flag('--kind') || 'background', busyMs: Number(flag('--busy-ms') ?? 3_600_000), asked: args.includes('--asks') };
  sessions.push(s);
  log(s, 'user', s.prompt);
  console.log(id);
} else if (args[0] === 'stub-tool') {
  const s = sessions.find((x) => x.id.startsWith(args[1]));
  if (!s) { console.error('No such session.'); process.exit(1); }
  const input = args.includes('--input') ? JSON.parse(args[args.indexOf('--input') + 1]) : {};
  const folder = path.join(process.env.LYNCEUS_SESSIONS, s.cwd.replace(/[^A-Za-z0-9]/g, '-'));
  const tu = `tu-${randomUUID().slice(0, 8)}`;
  const at = { timestamp: new Date().toISOString(), cwd: s.cwd, sessionId: s.id };
  const lines = [{ type: 'assistant', message: { role: 'assistant', id: `m-${tu}`, model: 'claude-stub', content: [{ type: 'tool_use', id: tu, name: args[2], input }], usage: { input_tokens: 1, output_tokens: 5 } }, ...at, uuid: randomUUID() }];
  if (!args.includes('--open')) lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu, content: 'ok' }] }, ...at, uuid: randomUUID() });
  fs.mkdirSync(folder, { recursive: true });
  fs.appendFileSync(path.join(folder, `${s.id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
} else if (args[0] === 'logs' || args[0] === 'attach') {
  if (args[0] === 'logs' && fs.existsSync(`${file}.nologs`)) { console.error('No log for this session.'); process.exit(1); }
  const n = sessions.findIndex((x) => x.id.startsWith(args[1]));
  if (n < 0) { console.error('No such session.'); process.exit(1); }
  const s = sessions[n];
  const waits = !s.stopped && !busy(s) && asks(s, n);
  const screen = waits
    ? `● ${s.name}\n\n  Which file should the stub change?\n  ❯ 1. src/queue.mjs\n    2. src/model.mjs\n    3. Type something.\n\n  esc to cancel`
    : `● ${s.name}\n\n  The stub works.`;
  if (args[0] === 'logs') console.log(screen);
  else {
    // A fake attach in a terminal: the screen, then after the first key a spinner of 4 KB every 20 ms, like a session that
    // works again. Its write blocks once nobody reads the terminal; a closed terminal fails it. Keys go to <STUB_STATE>.keys.
    process.stdout.write(`${screen}\n`);
    process.stdin.setRawMode?.(true);
    process.on('SIGTERM', () => process.exit(0));
    let spin = null;
    process.stdin.on('data', (d) => {
      fs.appendFileSync(`${file}.keys`, d);
      spin ??= setInterval(() => process.stdout.write(`\r${'·✻✽'.repeat(1400)}`), 20);
    });
  }
} else if (args[0] === 'stop') {
  const s = sessions.find((x) => x.id.startsWith(args[1]));
  if (!s) { console.error('No such session.'); process.exit(1); }
  s.stopped = true;
  console.log(`stopped ${s.id.slice(0, 8)}`);
}
// A reader (`claude logs`, a test) never sees a half-written file.
// Without STUB_STATE (a test that only needs the binary to exist) nothing is kept.
// `stub-tool` changes only a log and `attach` only reads: neither holds the lock, so neither writes the state.
if (file && args[0] !== 'stub-tool' && args[0] !== 'attach') {
  fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(sessions));
  fs.renameSync(`${file}.${process.pid}.tmp`, file);
}
