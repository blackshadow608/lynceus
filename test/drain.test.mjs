import test from 'node:test';
import assert from 'node:assert/strict';
import { assertIdleRuns } from '../src/drain.mjs';
import { matchesOrigin } from '../src/release-ci.mjs';

test('drain waits for a new Claude launch absent from a fresh list', () => {
  const run = {session_id:'abc12345', started_at:new Date().toISOString()};
  const check = lookup => assertIdleRuns([run], new Map(), new Map(), lookup);
  assert.throws(() => check(() => null), /Claude/);
  check(id => id === run.session_id ? 'stopped' : null);
  run.started_at = new Date(Date.now() - 130000).toISOString();
  check(() => null);
});

test('without an owner only a matching terminal Codex turn permits drain', () => {
  const run = {session_id:'codex:test', provider:'codex'};
  const last = {id:'turn', status:'completed'};
  const check = () => assertIdleRuns([run], new Map(), new Map([[run.session_id,last]]));
  assert.throws(check, /Codex/);
  run.turn_id = 'different';
  assert.throws(check, /Codex/);
  run.turn_id = last.id;
  check();
  last.status = 'running';
  assert.throws(check, /Codex/);
});

test('monitor and installer agree on SSH origins', () => {
  assert.ok(matchesOrigin('ssh://git@github.com/sample/app.git', 'sample/app'));
  assert.ok(!matchesOrigin('ssh://git@github.com.evil/sample/app.git', 'sample/app'));
});
