import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBenchPacket } from '../src/capture/bench.js';
import { sha256 } from '../src/contracts.js';
import { decodePage } from '../src/capture/page.js';
import { runJointAcceptance, runJointTrial, jointAcceptancePlan } from '../src/lab/joint-acceptance.js';
import { buildBenchEvidence } from '../src/lab/bench.js';

test('joint acceptance covers reset alarm location, timed verdicts and byte-exact late evidence', () => {
  const result = runJointAcceptance();
  assert.equal(result.alarmAfterReset.decision, 'held');
  assert.equal(result.alarmAfterReset.stateLink, 'observed');
  assert.deepEqual(result.latencyCounts, { within: 6, exceeded: 0, indeterminate: 0 });
  assert.equal(result.reviewCount, 2);
  assert.notEqual(result.firstReview.basisDigest, result.finalReview.basisDigest);
  assert.equal(result.audit.records, 35);
  assert.equal(result.audit.benchEntries, 11);
  assert.equal(result.verifiedCoverage, 'complete');
  assert.match(result.latePageHash, /^[a-f0-9]{64}$/);
});

test('the joint trial is one continuous firmware run split only by the thermal reset', () => {
  const trial = runJointTrial();
  const pages = trial.pages.map(page => decodePage(page));
  const before = pages.flatMap(page => page.records).filter(record => record.cycle <= 1);
  const after = pages.flatMap(page => page.records).filter(record => record.cycle >= 2);
  assert.ok(before.at(-1).tick > after[0].tick, 'the post-reset scale must restart below the pre-reset tick');
  assert.equal(after[0].tick, 10n);
  // Sequence ordering is unbroken even though the tick scale restarts.
  const all = [...before, ...after].sort((a, b) => a.sequence - b.sequence);
  assert.deepEqual(all.map(record => record.sequence), all.map((_record, index) => index + 1));
});

test('bench packets for the joint trial cite the same build and capture as the probe pages', () => {
  const trial = runJointTrial(jointAcceptancePlan());
  const bench = buildBenchEvidence(trial, { beaconError: 7n, driftPpm: 0 });
  const probe = decodePage(trial.pages[0]);
  for (const packet of bench.packets) {
    const decoded = decodeBenchPacket(packet);
    assert.equal(decoded.captureId, probe.captureId);
    assert.equal(decoded.digest, probe.digest);
    assert.equal(sha256(packet), decoded.sha);
  }
});
