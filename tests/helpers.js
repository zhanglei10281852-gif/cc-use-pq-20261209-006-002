import { captureTrial } from '../src/lab/capture.js';
import { laboratoryPlan } from '../src/lab/specimens.js';

export function runTrial(name = 'reference', options = {}, plan = laboratoryPlan()) {
  let tick = (1n << 53n) + 7n;
  return captureTrial(name, plan, { pageSize: 6, clock: () => (tick += 19n), ...options });
}

export function registerTrial(ledger, trial) {
  ledger.register(trial.binary);
  return ledger.declare(trial.captureId, trial.digest, trial.plan);
}

export function loadTrial(ledger, trial, pages = trial.pages.toReversed()) {
  registerTrial(ledger, trial);
  for (const page of pages) {
    ledger.ingest(page);
  }
  ledger.seal(trial.captureId, trial.lastSequence);
  return ledger.snapshot(trial.captureId);
}

export function oneSample(raw = 20, valid = 1, initial = 0) {
  return { trial: 'single', initial, samples: [{ key: 'sample', raw, valid }] };
}
