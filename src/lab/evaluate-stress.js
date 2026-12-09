import { performance } from 'node:perf_hooks';
import { compareSnapshots } from '../analysis/compare.js';
import { EvidenceLedger } from '../capture/ledger.js';
import { LIMITS, enforce, safeInteger } from '../contracts.js';
import { captureTrial } from './capture.js';
import { laboratoryPlan } from './specimens.js';

function createStressPlan(cycles) {
  const base = laboratoryPlan();
  return {
    trial: 'sustained-capture',
    initial: 0,
    samples: Array.from({ length: cycles }, (_entry, index) => {
      const original = base.samples[index % base.samples.length];
      return { ...original, key: original.key + '-' + index };
    }),
  };
}

function ingestAll(ledger, capture) {
  ledger.register(capture.binary);
  ledger.declare(capture.captureId, capture.digest, capture.plan);
  for (const page of capture.pages.toReversed()) {
    ledger.ingest(page);
  }
  ledger.seal(capture.captureId, capture.lastSequence);
}

function measure(operation) {
  const before = performance.now();
  const result = operation();
  return { result, milliseconds: Number((performance.now() - before).toFixed(2)) };
}

export function stressTrial(count) {
  const cycles = safeInteger(count, 1, LIMITS.trialSamples, 'stress sample count');
  const plan = createStressPlan(cycles);
  const ledger = new EvidenceLedger(':memory:', { writable: true });
  try {
    const capture = measure(() => [
      captureTrial('reference', plan, { pageSize: LIMITS.pageRecords }),
      captureTrial('candidate', plan, { pageSize: LIMITS.pageRecords }),
    ]);
    const [reference, candidate] = capture.result;
    const ingestion = measure(() => {
      ingestAll(ledger, reference);
      ingestAll(ledger, candidate);
    });
    const audit = measure(() => [ledger.audit(reference.captureId), ledger.audit(candidate.captureId)]);
    const comparison = measure(() => compareSnapshots(...ledger.snapshots([reference.captureId, candidate.captureId])));
    const { summary } = comparison.result;
    enforce(summary.completeComparison && summary.matched + summary.changed === cycles,
      'stress run did not account for every invocation');
    enforce(audit.result[0].records === reference.lastSequence && audit.result[1].records === candidate.lastSequence,
      'stress run raw audit and binary execution disagree on record counts');
    return {
      cycles,
      reference: audit.result[0],
      candidate: audit.result[1],
      summary,
      elapsedMs: {
        capture: capture.milliseconds,
        ingestion: ingestion.milliseconds,
        audit: audit.milliseconds,
        comparison: comparison.milliseconds,
      },
      processPeakRssKiB: process.resourceUsage().maxRSS,
    };
  } finally {
    ledger.close();
  }
}
