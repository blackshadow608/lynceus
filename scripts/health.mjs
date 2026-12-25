#!/usr/bin/env node
import { runHealth } from '../src/provider-health.mjs';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--json')) {
  console.error('Usage: node scripts/health.mjs [--json]');
  process.exitCode = 2;
} else {
  const report = await runHealth();
  if (args.length) console.log(JSON.stringify(report));
  else for (const { name, status, message, fix } of report.checks) {
    console.log(`${status.padEnd(4)}  ${name} — ${message}${fix ? ' ' + fix : ''}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}
