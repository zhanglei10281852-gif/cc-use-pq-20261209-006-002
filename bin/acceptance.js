import { performance } from 'node:perf_hooks';
import { enforce } from '../src/contracts.js';
import { runDemo } from '../src/lab/demo.js';
import { stressTrial } from '../src/lab/evaluate-stress.js';

const started = performance.now();
const { comparison, limitedComparison, limited, proof } = runDemo();
const stress = stressTrial(6000);
const wallTimeMs = Number((performance.now() - started).toFixed(2));
enforce(wallTimeMs <= 30_000, 'full laboratory acceptance exceeded 30 seconds');
enforce(stress.processPeakRssKiB <= 512 * 1024, 'full laboratory acceptance exceeded 512 MiB peak RSS');

console.log(JSON.stringify({
  completeComparison: comparison.summary,
  incompleteComparison: limitedComparison.summary,
  incompleteSamples: limitedComparison.unavailable,
  missingSequences: limited.gaps,
  rawWitness: proof,
  stress,
  wallTimeMs,
}, (_key, item) => typeof item === 'bigint' ? String(item) : item, 2));
