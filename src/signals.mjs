// Agent signals: the few facts that a log or a note cannot give. An agent writes one line
// in its reply, `::signal {json}`, and the tool reads it back from the session log.
//   {"type":"validation","result":"pass"|"fail","text":"what was checked / what failed"}
//   {"type":"input","text":"the question for the user"}
//   {"type":"stage","to":"<stage id or label>","text":"why (optional)"}
// One event = { type, ts, text, result?, to? }. A line that is not valid is ignored.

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
      e.result = j.result;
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

// External rechecks cover the feature only through the reported completion time.
// Keep the original agent signals intact for Sessions.
export function checkStatus(sessions = [], receipt = '') {
  const v = (s) => s.signal?.validation;
  const t = (s) => Date.parse(v(s)?.ts) || 0;
  let pass = recheck(receipt);
  for (const s of sessions) {
    if (v(s)?.result === 'pass' && t(s) > (Date.parse(pass?.ts) || 0)) pass = v(s);
  }
  const lastPass = Date.parse(pass?.ts) || 0;
  const failed = sessions.filter((s) => v(s)?.result === 'fail' && (!lastPass || t(s) >= lastPass));
  return { failed, passed: failed.length ? null : pass };
}

export function openFailures(sessions) {
  return checkStatus(sessions).failed;
}
