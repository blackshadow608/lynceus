import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { verifyCI } from '../src/release-ci.mjs';

const repo = 'example/project';
const tag = 'v1.2.3';
const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const run = (ref, fields = {}) => ({
  id: ref === 'main' ? 100 : 200, run_number: 10, run_attempt: 1,
  event: 'push', head_branch: ref, head_sha: sha, path: '.github/workflows/test.yml',
  status: 'completed', conclusion: 'success', ...fields,
});
const jobs = (fields = {}) => ['ubuntu-latest', 'macos-latest'].map((os) => ({
  name: `test (${os})`, status: 'completed', conclusion: 'success', ...fields,
}));
const list = (key, items, count = items.length, headers = {}) => new Response(JSON.stringify({ total_count: count, [key]: items }), { headers });

function fixture({ main = [run('main')], release = [run(tag)], jobLists = {}, override } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(url);
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.github.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(new Headers(options.headers).has('authorization'), false);
    const overridden = override?.(parsed);
    if (overridden !== undefined) return overridden;
    if (parsed.pathname === `/repos/${repo}/actions/workflows/test.yml/runs`) {
      assert.equal(parsed.searchParams.get('event'), 'push');
      assert.equal(parsed.searchParams.get('head_sha'), sha);
      assert.equal(parsed.searchParams.get('per_page'), '100');
      const ref = parsed.searchParams.get('branch');
      assert.ok(['main', tag].includes(ref));
      return list('workflow_runs', ref === 'main' ? main : release);
    }
    const attempt = parsed.pathname.match(new RegExp(`^/repos/${repo}/actions/runs/(\\d+)/attempts/(\\d+)/jobs$`));
    assert.ok(attempt, `Unexpected URL ${url}`);
    assert.equal(parsed.searchParams.get('per_page'), '100');
    const [, id, number] = attempt;
    return list('jobs', jobLists[`${id}/${number}`] ?? jobs());
  };
  return { calls, verify: (input = {}) => verifyCI({ repo, tag, sha, fetchImpl, ...input }) };
}

test('requires exact successful test workflow push evidence for main and tag, selecting latest run and attempt', async () => {
  const { calls, verify } = fixture({ main: [
    run('main', { id: 90, run_number: 9, run_attempt: 5, conclusion: 'failure' }),
    run('main', { id: 101, run_number: 11, run_attempt: 1, conclusion: 'failure' }),
    run('main', { id: 101, run_number: 11, run_attempt: 2 }),
    run('main', { id: 102, run_number: 12, head_sha: otherSha }),
    run('main', { id: 103, run_number: 13, event: 'pull_request' }),
    run('topic', { id: 104, run_number: 14 }),
    run('main', { id: 105, run_number: 15, path: '.github/workflows/other.yml' }),
  ] });
  const evidence = await verify();
  assert.equal(evidence.status, 'passed');
  assert.deepEqual(evidence.runs, [
    { ref: 'main', url: `https://github.com/${repo}/actions/runs/101`, id: 101, attempt: 2 },
    { ref: tag, url: `https://github.com/${repo}/actions/runs/200`, id: 200, attempt: 1 },
  ]);
  assert.deepEqual(calls.filter((url) => url.includes('/jobs')).sort(), [
    `https://api.github.com/repos/${repo}/actions/runs/101/attempts/2/jobs?per_page=100`,
    `https://api.github.com/repos/${repo}/actions/runs/200/attempts/1/jobs?per_page=100`,
  ]);
});

test('a newer failure or pending rerun supersedes an earlier successful run', async () => {
  for (const [fields, expected] of [
    [{ run_attempt: 2, conclusion: 'failure' }, 'failed'],
    [{ run_attempt: 2, conclusion: 'cancelled' }, 'failed'],
    [{ run_attempt: 2, conclusion: 'timed_out' }, 'failed'],
    [{ run_attempt: 2, status: 'in_progress', conclusion: null }, 'waiting'],
    [{ run_attempt: 2, status: 'queued', conclusion: null }, 'waiting'],
    [{ run_attempt: 2, conclusion: null }, 'unknown'],
  ]) {
    const { verify, calls } = fixture({ release: [run(tag), run(tag, fields)] });
    const check = await verify();
    assert.equal(check.status, expected);
    assert.equal(check.runs[1].attempt, 2);
    assert.ok(!calls.some((url) => url.includes('/runs/200/')));
  }
  const { verify } = fixture({ main: [run('main'), run('main', { id: 101, run_number: 11, conclusion: 'failure' })] });
  assert.equal((await verify()).status, 'failed');
});

test('missing exact push on either ref cannot pass', async () => {
  for (const input of [
    { main: [] }, { release: [] }, { release: [run('main')] },
    { main: [run('main', { head_sha: otherSha })] },
    { release: [run(tag, { event: 'pull_request' })] },
    { release: [run(tag, { path: `.github/workflows/test.yml@refs/heads/${tag}` })] },
  ]) {
    assert.equal((await fixture(input).verify()).status, 'waiting');
  }
});

test('both required jobs must succeed in each latest attempt', async () => {
  for (const ref of ['100/1', '200/1']) {
    for (const [jobList, expected] of [
      [jobs().slice(0, 1), 'unknown'],
      [[...jobs(), jobs()[0]], 'unknown'],
      [jobs({ conclusion: 'failure' }), 'failed'],
      [jobs({ conclusion: 'cancelled' }), 'failed'],
      [jobs({ conclusion: 'skipped' }), 'failed'],
      [jobs({ status: 'in_progress', conclusion: null }), 'waiting'],
      [jobs({ conclusion: null }), 'unknown'],
      [jobs({ head_sha: otherSha }), 'unknown'],
      [jobs({ run_id: 999 }), 'unknown'],
      [jobs({ run_attempt: 2 }), 'unknown'],
    ]) {
      assert.equal((await fixture({ jobLists: { [ref]: jobList } }).verify()).status, expected, ref);
    }
  }
  const { verify } = fixture({ main: [run('main', { run_attempt: 2 })], jobLists: { '100/2': [jobs()[0]] } });
  assert.equal((await verify()).status, 'unknown');
});

test('malformed, ambiguous, or paginated evidence fails closed', async () => {
  for (const main of [
    [null], [run('main', { id: '100' })], [run('main', { run_number: undefined })],
    [run('main', { run_attempt: 0 })], [run('main', { status: 'something-new' })],
    [run('main'), run('main')], [run('main'), run('main', { id: 101 })],
  ]) {
    assert.equal((await fixture({ main }).verify()).status, 'unknown');
  }
  assert.equal((await fixture({ release: [run(tag, { id: 100 })] }).verify()).status, 'unknown');
  for (const response of [
    () => new Response('bad json'),
    () => new Response('{}'),
    () => new Response('{}', { status: 403 }),
    () => new Response('{}', { status: 429 }),
    () => list('workflow_runs', [run('main')], 2),
    () => list('workflow_runs', [run('main')], 1, { link: '<https://api.github.com/page2>; rel="next"' }),
  ]) {
    const { verify } = fixture({ override: (url) => url.searchParams.get('branch') === 'main' ? response() : undefined });
    assert.equal((await verify()).status, 'unknown');
  }
  for (const response of [
    () => list('jobs', jobs(), 3),
    () => list('jobs', jobs(), 2, { link: '<https://api.github.com/page2>; rel="next"' }),
    () => list('jobs', [null]),
  ]) {
    const { verify } = fixture({ override: (url) => url.pathname.includes('/runs/100/') ? response() : undefined });
    assert.equal((await verify()).status, 'unknown');
  }
});

test('a network error or timeout, including during JSON reading, is unknown', async (t) => {
  const { verify } = fixture({ override: () => { throw new Error('offline'); } });
  assert.equal((await verify()).status, 'unknown');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  const check = verifyCI({ repo, tag, sha, fetchImpl: (_url, { signal }) => {
    signals.push(signal);
    return { ok: true, json: () => new Promise(() => {}) };
  } });
  t.mock.timers.tick(10_000);
  const evidence = await check;
  assert.equal(evidence.status, 'unknown');
  assert.match(evidence.reason, /timed out/);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal.aborted));
});

test('invalid inputs never call fetch, and the CLI returns machine-readable refusal', async () => {
  const { verify, calls } = fixture();
  for (const input of [{ repo: 'https://github.com/example/project' }, { repo: 'example/..' }, { sha: 'abc' }, { tag: 'main' }]) {
    assert.equal((await verify(input)).status, 'unknown');
  }
  assert.deepEqual(calls, []);
  const cli = spawnSync(process.execPath, ['src/release-ci.mjs', repo, tag, 'short'], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.equal(JSON.parse(cli.stdout).status, 'unknown');
});

test('the standalone CLI returns successful JSON with injected offline evidence', () => {
  const responses = {
    main: { total_count: 1, workflow_runs: [run('main')] },
    [tag]: { total_count: 1, workflow_runs: [run(tag)] },
    jobs: { total_count: 2, jobs: jobs() },
  };
  const preload = `globalThis.fetch = async (url) => new Response(JSON.stringify(${JSON.stringify(responses)}[new URL(url).searchParams.get('branch') ?? 'jobs']));`;
  const cli = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'src/release-ci.mjs', repo, tag, sha], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).status, 'passed');
});
