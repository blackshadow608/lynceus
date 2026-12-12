import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allQueueRuns, backfillQueueRuns } from './store.mjs';
import { config } from './config.mjs';
import { tally, table } from './outcomes.mjs';

// `npm run -s picks`: how queue runs ended, per model, effort and pick source (note, picked,
// default). Reads the table `queue_runs`; the first call also reads the old queue log once.
export function picksText() {
  backfillQueueRuns(path.join(config.dataDir, 'queue.json'));
  return table(tally(allQueueRuns()));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.stdout.write(picksText() + '\n');
