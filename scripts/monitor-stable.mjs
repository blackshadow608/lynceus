// Run from the upgraded stable checkout, independently of any Lynceus worker.
import fs from 'node:fs';
import { macFile } from '../src/mac-verification.mjs';
import { execFileSync } from 'node:child_process';
import { config, ROOT } from '../src/config.mjs';
import { saveReceipt } from '../src/stable-monitor.mjs';
import { verifyCI } from '../src/release-ci.mjs';

const [repo, tag, sha, key, ...extra] = process.argv.slice(2);
if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !/^v\d+\.\d+\.\d+$/.test(tag || '') ||
    !/^[0-9a-f]{40}$/.test(sha || '') || !key || extra.length) throw Error('Expected owner/repo vX.Y.Z full-sha feature-key');
const git = (...args) => execFileSync('git', args, {cwd: ROOT, encoding:'utf8'}).trim();
const get = async (endpoint, opts) => {
  const res = await fetch('http://127.0.0.1:' + config.port + endpoint, { ...opts, redirect:'error', signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw Error(endpoint + ' failed: ' + res.status);
  return res.json();
};
const record = (data) => {
  const result = { ...data, key, repo, tag, sha, at: new Date().toISOString() };
  saveReceipt(config.dataDir, result);
  console.log(JSON.stringify(result));
};
try {
  const origin = git('remote', 'get-url', 'origin');
  if (!['https://github.com/', 'git@github.com:'].some(prefix => origin.replace(/\.git$/, '') === prefix + repo))
    throw Error('Stable origin does not match the requested repository');
  const ci = await verifyCI({repo, tag, sha});
  if (ci.status !== 'passed') {
    record(ci);
    process.exitCode = 1;
  } else {
    if (git('rev-parse', 'HEAD') !== sha || git('rev-parse', tag + '^{commit}') !== sha || git('status','--porcelain'))
      throw Error('Expected a clean checkout at the exact release');
    const mac = JSON.parse(fs.readFileSync(macFile(config.dataDir, sha), 'utf8'));
    if (mac.repo !== repo || mac.tag !== tag || mac.sha !== sha || mac.platform !== 'darwin' ||
        mac.status !== 'passed' || !(Date.parse(mac.at) <= Date.now())) throw Error('Missing local macOS verification');
    const runtime = await get('/api/runtime');
    if (runtime.commit !== sha || runtime.root !== ROOT || runtime.vault !== config.vault || runtime.data !== config.dataDir)
      throw Error('Wrong running process, revision or configuration');
    const board = await get('/api/board');
    const feature = board.features.find(row => row.key === key);
    if (feature?.progress?.unit !== 'tickets' || !feature.progress.total || feature.release?.commit !== sha ||
        feature.release?.tag !== tag || feature.monitorPolicy !== 'github-stable ' + repo)
      throw Error('Missing ticket or mismatched release and policy');
    const rpc = await get('/mcp',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'next',arguments:{key}}})});
    if (rpc.result?.isError || !rpc.result?.content?.[0]?.text?.startsWith(key + ' ·')) throw Error('MCP probe failed');
    if (git('rev-parse','HEAD') !== sha) throw Error('Checkout changed during verification');
    record({status:'passed',runs:ci.runs,installed:sha,smoke:true,mac});
  }
} catch (error) {
  record({status:'failed',reason:error.message});
  process.exitCode = 1;
}
