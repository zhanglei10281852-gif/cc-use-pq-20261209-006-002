import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSnapshots } from '../src/analysis/compare.js';
import { findMissingRanges, reconstruct } from '../src/analysis/reconstruct.js';
import { EvidenceLedger } from '../src/capture/ledger.js';
import { decodePage, encodePage } from '../src/capture/page.js';
import { laboratoryPlan } from '../src/lab/specimens.js';
import { loadTrial, oneSample, registerTrial, runTrial } from './helpers.js';

function createLedger(t) {
  const ledger = new EvidenceLedger(':memory:', { writable: true });
  t.after(() => ledger.close());
  return ledger;
}

test('version comparison uses normalized path, outcome and archive provenance end to end', t => {
  const ledger = createLedger(t);
  const reference = runTrial();
  const candidate = runTrial('candidate', { pageSize: 5 });
  loadTrial(ledger, reference);
  loadTrial(ledger, candidate);
  const [a, b] = ledger.snapshots([reference.captureId, candidate.captureId]);
  const comparison = compareSnapshots(a, b);
  assert.equal(comparison.summary.completeComparison, true);
  assert.equal(comparison.summary.firstProbeChange, 'baseline');
  assert.equal(comparison.summary.firstControlChange, 'fall');
  assert.equal(comparison.summary.firstResultChange, 'ramp');
  assert.deepEqual(comparison.unavailable, []);

  const fall = comparison.diffs.find(diff => diff.key === 'fall');
  assert.equal(fall.referenceDecision, 'clear');
  assert.equal(fall.candidateDecision, 'held');
  assert.equal(fall.referenceResult, 0);
  assert.equal(fall.candidateResult, 0);
  const ramp = comparison.diffs.find(diff => diff.key === 'ramp');
  assert.equal(ramp.referenceResult, 0);
  assert.equal(ramp.candidateResult, 1);
  assert.equal(ramp.controlChanged, true);
  const witness = ramp.firstDifferentProbe.candidate;
  const evidence = ledger.evidence(b.capture.id, witness.sequence);
  assert.equal(evidence[0].record.offset, witness.offset);
  assert.equal(evidence[0].record.value, 20);
  assert.equal(evidence[0].record.tick.toString(), witness.tick);

  const variant = runTrial('reference', { pageSize: 2 });
  const same = compareSnapshots(a, loadTrial(ledger, variant));
  assert.equal(same.summary.matched, reference.plan.samples.length);
  assert.deepEqual(same.diffs, []);
});

test('a missing middle page makes a whole invocation unavailable and breaks the established state link', t => {
  const ledger = createLedger(t);
  const reference = runTrial();
  const candidate = runTrial('candidate');
  const a = loadTrial(ledger, reference);
  const missing = candidate.pages.find(page => decodePage(page).records[0].cycle === 3);
  const b = loadTrial(ledger, candidate, candidate.pages.filter(page => page !== missing).toReversed());
  const report = reconstruct(b);
  assert.equal(report.status, 'sealed');
  assert.equal(report.overall, 'limited');
  assert.deepEqual(report.gaps, [{ from: 19, to: 24 }]);
  assert.equal(report.samples[3].status, 'missing');
  assert.equal(report.samples[3].stateLink, 'unknown');
  assert.equal(report.samples[4].stateLink, 'observed');
  assert.equal(report.samples[5].stateLink, 'matched');

  const compared = compareSnapshots(a, b);
  assert.deepEqual(compared.unavailable, [{ key: 'fall', reference: 'complete', candidate: 'missing' }]);
  assert.equal(compared.summary.completeComparison, false);
  const ramp = compared.diffs.find(diff => diff.key === 'ramp');
  assert.equal(ramp.verifiedPrefix, false);
  assert.equal(ramp.candidateResult, 1);
});

test('a cut within a call is partial even when the observed residual roles are valid', t => {
  const ledger = createLedger(t);
  const capture = runTrial('reference', { pageSize: 2 }, oneSample());
  const snapshot = loadTrial(ledger, capture, [capture.pages[2], capture.pages[0]]);
  const { samples, gaps } = reconstruct(snapshot);
  assert.deepEqual(gaps, [{ from: 3, to: 4 }]);
  const [sample] = samples;
  assert.equal(sample.status, 'partial');
  assert.equal(sample.result, undefined);
  assert.deepEqual(sample.observed.map(event => event.role), ['begin', 'prior', 'alarm', 'end']);
  assert.deepEqual(ledger.evidence(capture.captureId, 3), []);
});

test('quality, decision and state-chain contradictions retain witnesses without usable decisions', t => {
  const ledger = createLedger(t);
  for (const [specimen, mutate, expected] of [
    ['reference', rows => { rows[1].value = 1; }, /preceding established state/],
    ['reference', rows => { rows[2].value = 0; }, /quality disagrees/],
    ['candidate', rows => { rows[4].value = 0; }, /decision, retained state and terminal/],
    ['reference', rows => { rows[3].offset = rows[0].offset; }, /duplicate role/],
  ]) {
    const capture = runTrial(specimen, {}, oneSample(25));
    const page = decodePage(capture.pages[0]);
    mutate(page.records);
    const snapshot = loadTrial(ledger, capture, [encodePage(page)]);
    const row = reconstruct(snapshot).samples[0];
    assert.equal(row.status, 'inconsistent');
    assert.equal(row.result, undefined);
    assert.equal(row.observed.length, 6);
    assert.match(row.issues.join(' '), expected);
  }
});

test('sealed missing suffix has a known range while open capture tail remains unbounded', t => {
  const ledger = createLedger(t);
  const capture = runTrial();
  registerTrial(ledger, capture);
  ledger.ingest(capture.pages[1]);
  const open = reconstruct(ledger.snapshot(capture.captureId));
  assert.deepEqual(open.gaps, [{ from: 1, to: 6 }]);
  assert.equal(open.lastSequence, null);
  assert.equal(open.status, 'open');
  assert.equal(open.samples[0].status, 'missing');
  assert.equal(open.samples[1].status, 'complete');

  ledger.seal(capture.captureId, capture.lastSequence);
  const closed = reconstruct(ledger.snapshot(capture.captureId));
  assert.deepEqual(closed.gaps, [{ from: 1, to: 6 }, { from: 13, to: capture.lastSequence }]);
  assert.equal(closed.samples[1].stateLink, 'observed');
  assert.equal(closed.counts.complete, 1);
  assert.equal(closed.overall, 'limited');
  assert.deepEqual(findMissingRanges([], 0), []);
  assert.deepEqual(findMissingRanges([], 6), [{ from: 1, to: 6 }]);
});

test('captures over distinct stimuli, order or initial state cannot produce a firmware comparison', t => {
  const ledger = createLedger(t);
  const reference = loadTrial(ledger, runTrial());
  const changed = laboratoryPlan();
  changed.samples[0].raw++;
  const candidate = loadTrial(ledger, runTrial('candidate', {}, changed));
  assert.throws(() => compareSnapshots(reference, candidate), /plans disagree at sample baseline/);

  const reversed = laboratoryPlan();
  reversed.samples.reverse();
  const reorder = loadTrial(ledger, runTrial('candidate', {}, reversed));
  assert.throws(() => compareSnapshots(reference, reorder), /plans disagree at sample baseline/);

  const initial = loadTrial(ledger, runTrial('candidate', {}, { ...laboratoryPlan(), initial: 1 }));
  assert.throws(() => compareSnapshots(reference, initial), /initial alarm state/);
});
