// Agent signals: the few facts that a log or a note cannot give. An agent writes one line
// in its reply, `::signal {json}`, and the tool reads it back from the session log.
//   {"type":"validation","result":"pass"|"fail","text":"what was checked / what failed",
//    "check":"stable check name (optional; full-suite covers every check)","revision":"exact revision (optional)"}
//   {"type":"input","text":"the question for the user"}
//   {"type":"stage","to":"<stage id or label>","text":"why (optional)"}
// A line that is not valid is ignored.

const LINE = /^[ \t>*-]*::signal[ \t]+(\{.*\})[ \t`]*$/gm;
const clip = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);

export function readSignals(text, ts) {
  const out = [];
  for (const m of String(text).matchAll(LINE)) {
    let j;
    try { j = JSON.parse(m[1]); } catch { continue; }
    if (!j || typeof j !== 'object') continue;
    const e = { type: String(j.type || ''), ts: ts || null, text: clip(j.text) };
    if (e.type === 'validation') {
      if (j.result !== 'pass' && j.result !== 'fail') continue;
      if (['check', 'revision'].some((key) => key in j && (typeof j[key] !== 'string' || !j[key].trim()))) continue;
      e.result = j.result;
      if (j.check) e.check = j.check.trim();
      if (j.revision) e.revision = j.revision.trim();
    } else if (e.type === 'stage') {
      e.to = clip(j.to);
      if (!e.to) continue;
    } else if (e.type === 'input') {
      if (!e.text) continue;
    } else continue;
    out.push(e);
  }
  return out;
}

// A reply without its signal lines: they are shown as events, not as text.
export const stripSignals = (text) => String(text).replace(/^[ \t>*-]*::signal[ \t]+\{.*\}[ \t`]*\n?/gm, '').trim();

// The newest event of each type: what the pages show.
export function latestSignals(list = []) {
  const last = {};
  for (const e of list) last[e.type] = e;
  return last;
}

export function recheck(value = '', now = Date.now()) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) pass (\S.*)$/.exec(value);
  if (!match) return null;
  const time = Date.parse(match[1]);
  if (!(time <= now) || new Date(time).toISOString() !== match[1]) return null;
  return { ts: match[1], text: match[2] };
}

// Older agents wrote commands in the description, e.g. "npm test: 2 tests failed".
// Keep arguments in the name: a run of one test file cannot cover the whole command.
function checkName(event) {
  if (event.check) return event.check;
  const command = /\b((?:npm|npx|node|git|pytest|python3?|make|cargo|go|pnpm|yarn)\b[^`]*?)(?:`|:\s|\s+(?:passed|failed|interrupted)\b|$)/i;
  return command.exec(event.text?.trim())?.[1].trim() || null;
}

// Supply session.signals in log order for the full history, or signal.validation for
// legacy summaries. failed has one session per row, with its newest outstanding
// failure in signal.validation. The original session and events are never changed.
export function checkStatus(sessions = [], receipt = '') {
  const external = recheck(receipt);
  const externalTime = Date.parse(external?.ts);
  let passed = external;
  const passes = [];
  const failures = [];
  for (const session of sessions) {
    const history = session.signals?.filter((e) => e.type === 'validation') ?? [session.signal?.validation];
    for (const [index, event] of history.entries()) {
      if (!event) continue;
      const evidence = { session, event, index, time: Date.parse(event.ts) || 0, check: checkName(event) };
      if (event.result === 'fail') failures.push(evidence);
      if (event.result !== 'pass' || !evidence.time) continue;
      passes.push(evidence);
      if (evidence.time > (Date.parse(passed?.ts) || 0)) passed = event;
    }
  }

  const open = new Map();
  for (const failure of failures) {
    if (externalTime > failure.time) continue;
    const cleared = passes.some((pass) =>
      (pass.time > failure.time || (pass.time === failure.time && pass.session === failure.session && pass.index > failure.index)) &&
      pass.event.revision === failure.event.revision &&
      (pass.event.check === 'full-suite' || pass.check === failure.check));
    if (cleared) continue;
    const previous = open.get(failure.session);
    if (!previous || failure.time >= previous.time) open.set(failure.session, failure);
  }
  const failed = Array.from(open.values(), ({ session, event }) =>
    session.signal?.validation === event ? session : { ...session, signal: { ...session.signal, validation: event } });
  return { failed, passed: failed.length ? null : passed };
}

export function openFailures(sessions) {
  return checkStatus(sessions).failed;
}
