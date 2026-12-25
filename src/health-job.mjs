// Board and MCP share one in-flight check. No background scheduling.
let running;
export function healthJob() {
  if (!running) running = import('./provider-health.mjs')
    .then(({ runHealth }) => runHealth())
    .then(({ checks, ok }) => ({ at: Date.now(), checks, ok }))
    .catch(() => { throw new Error('Diagnostics failed. Run npm run health in the Lynceus checkout.'); })
    .finally(() => { running = null; });
  return running;
}
