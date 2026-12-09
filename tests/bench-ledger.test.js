import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeBenchPacket, encodeBenchPacket } from '../src/capture/bench.js';
import { EvidenceLedger } from '../src/capture/ledger.js';
import { decodePage, encodePage } from '../src/capture/page.js';
import { reconstruct } from '../src/analysis/reconstruct.js';
import { parsePlan } from '../src/contracts.js';
import { captureTrial } from '../src/lab/capture.js';
import { buildBenchEvidence } from '../src/lab/bench.js';
import { registerTrial, runTrial } from './helpers.js';

function resetPlan() {
  return parsePlan({
    trial: 'reset-case',
    initial: 0,
    timing: { limit: '20000', driftPpm: 1000 },
    samples: [
      { key: 'a', raw: 5, valid: 1 },
      { key: 'b', raw: 25, valid: 1 },
      { key: 'c', raw: 18, valid: 1 },
      { key: 'd', raw: 8, valid: 1 },
    ],
  });
}

function resetTrial(plan = resetPlan()) {
  let tick = 10000n;
  let lastCycle = -1;
  return captureTrial('reference', plan, {
    pageSize: 2,
    resets: [{ afterCycle: 1 }],
    clock: cycle => {
      if (cycle !== lastCycle) {
        lastCycle = cycle;
        if (cycle === 2) {
          tick = 0n;
        }
      }
      return tick += 10n;
    },
  });
}

function archiveReset(ledger, trial, bench) {
  registerTrial(ledger, trial);
  for (const packet of bench?.packets ?? []) {
    ledger.ingestBench(packet);
  }
  for (const page of trial.pages.toReversed()) {
    ledger.ingest(page);
  }
}

function inMemory(t) {
  const ledger = new EvidenceLedger(':memory:', { writable: true });
  t.after(() => ledger.close());
  return ledger;
}

function renumber(entries, offset = 0) {
  return entries.map((entry, index) => ({ ...entry, sequence: index + offset + 1 }));
}

test('a low post-reset tick enters the same trial once the bench reset marker is archived', t => {
  const ledger = inMemory(t);
  const trial = resetTrial();
  const bench = buildBenchEvidence(trial, { beaconError: 3n, driftPpm: 1000 });
  archiveReset(ledger, trial, bench);
  const snapshot = ledger.snapshot(trial.captureId);
  assert.equal(snapshot.events.length, trial.lastSequence);
  assert.equal(snapshot.bench.length, bench.entries.length);

  const report = reconstruct(snapshot);
  assert.equal(report.timing.resets.length, 1);
  assert.equal(report.timing.resets[0].cycle, 1);
  assert.deepEqual(report.samples.map(sample => sample.clockSegment), [0, 0, 1, 1]);
  // The reset re-anchors the alarm state chain instead of manufacturing a contradiction.
  assert.equal(report.samples[2].stateLink, 'observed');
  assert.equal(report.samples[2].status, 'complete');
  assert.equal(report.samples[2].decision, 'held');
});

test('the same low tick without a reset marker still conflicts as a backwards segment tick', t => {
  const ledger = inMemory(t);
  const trial = resetTrial();
  registerTrial(ledger, trial);
  const pages = trial.pages.map(page => ({ page, decoded: decodePage(page) }));
  // Archive the page immediately before the reset boundary (cycle 1, high ticks).
  const lastBefore = pages.find(item => item.decoded.records.at(-1).cycle === 1);
  ledger.ingest(lastBefore.page);
  // The first post-reset page (cycle 2, low ticks) now looks like an in-segment backwards jump.
  const firstAfter = pages.find(item => item.decoded.records[0].cycle === 2);
  assert.throws(() => ledger.ingest(firstAfter.page), /backwards/);
});

test('duplicate and conflicting bench packets follow the same all-or-nothing rules as probe pages', t => {
  const ledger = inMemory(t);
  const trial = resetTrial();
  const bench = buildBenchEvidence(trial, { beaconError: 3n, driftPpm: 1000 });
  registerTrial(ledger, trial);
  const first = bench.packets[0];
  assert.equal(ledger.ingestBench(first).status, 'accepted');
  assert.equal(ledger.ingestBench(first).status, 'duplicate');
  const decoded = decodeBenchPacket(first);
  const altered = encodeBenchPacket({
    ...decoded,
    entries: decoded.entries.map(entry =>
      entry.kind === 'beacon' ? { ...entry, error: entry.error + 1n } : entry),
  });
  assert.throws(() => ledger.ingestBench(altered), /already holds different evidence/);
});

test('bench entries that contradict reset boundaries or stimulus order are refused', t => {
  const ledger = inMemory(t);
  const trial = resetTrial();
  const bench = buildBenchEvidence(trial, { beaconError: 3n, driftPpm: 1000 });
  registerTrial(ledger, trial);
  const decoded = decodeBenchPacket(bench.packets[0]);
  const badReset = encodeBenchPacket({
    ...decoded,
    entries: decoded.entries.map(entry =>
      entry.kind === 'reset' ? { ...entry, cycle: 0 } : entry),
  });
  assert.throws(() => ledger.ingestBench(badReset), /reset boundary/);
  const duplicateStimulus = encodeBenchPacket({
    ...decoded,
    packetNo: 50,
    entries: [
      { kind: 'stimulus', sequence: 100, benchTime: 1n, cycle: 0 },
      { kind: 'stimulus', sequence: 101, benchTime: 2n, cycle: 0 },
    ],
  });
  assert.throws(() => ledger.ingestBench(duplicateStimulus), /duplicate stimulus/);
});

test('a late probe page that breaks tick order inside one segment is still rejected', t => {
  const ledger = inMemory(t);
  const trial = runTrial();
  registerTrial(ledger, trial);
  const first = decodePage(trial.pages[0]);
  const second = decodePage(trial.pages[1]);
  // Mutate a middle page so its ticks fall below the already-archived preceding page.
  const wrong = encodePage({ ...second, records: second.records.map(record => ({ ...record, tick: 4n })) });
  ledger.ingest(first.bytes);
  assert.throws(() => ledger.ingest(wrong), /backwards/);
});

test('latency stays indeterminate until beacons arrive, then the same branch gains a timed verdict', t => {
  const ledger = inMemory(t);
  const trial = resetTrial();
  const bench = buildBenchEvidence(trial, { beaconError: 3n, driftPpm: 1000 });
  registerTrial(ledger, trial);
  // Reset markers and probe pages establish the segmented board evidence first.
  bench.entries.filter(entry => entry.kind !== 'beacon').forEach(() => {});
  const nonBeaconEntries = bench.entries.filter(entry => entry.kind !== 'beacon');
  ledger.ingestBench(encodeBenchPacket({
    captureId: trial.captureId,
    digest: trial.digest,
    packetNo: 1,
    entries: renumber(nonBeaconEntries),
  }));
  for (const page of trial.pages.toReversed()) {
    ledger.ingest(page);
  }
  const cold = reconstruct(ledger.snapshot(trial.captureId));
  assert.equal(cold.samples[0].status, 'complete');
  assert.equal(cold.samples[0].latency.status, 'indeterminate');
  assert.match(cold.samples[0].latency.reason, /bracketing beacon/);

  // The beacon observations are appended in a later bench packet while the capture stays open.
  const beaconEntries = bench.entries.filter(entry => entry.kind === 'beacon');
  ledger.ingestBench(encodeBenchPacket({
    captureId: trial.captureId,
    digest: trial.digest,
    packetNo: 2,
    entries: renumber(beaconEntries, nonBeaconEntries.length),
  }));
  const warm = reconstruct(ledger.snapshot(trial.captureId));
  assert.deepEqual(warm.timing.latencyCounts, { within: 4, exceeded: 0, indeterminate: 0 });
  assert.deepEqual(warm.samples.map(sample => sample.decision),
    cold.samples.map(sample => sample.decision));
});

test('a tight limit crossed only by part of the error interval stays indeterminate', t => {
  const ledger = inMemory(t);
  const trial = resetTrial();
  const bench = buildBenchEvidence(trial, { beaconError: 1000n, driftPpm: 1000 });
  archiveReset(ledger, trial, bench);
  const report = reconstruct(ledger.snapshot(trial.captureId));
  const crossing = report.samples.find(sample => {
    const interval = sample.latency.interval;
    return interval && BigInt(interval.low) <= 4999n && BigInt(interval.high) >= 5001n;
  });
  assert.ok(crossing, 'expected a latency interval straddling a test limit');
  const plan = parsePlan({ ...trial.plan });
  plan.samples[crossing.cycle].limit = '5000';
  const verdict = qualify(ledger, trial, plan, crossing.cycle);
  assert.equal(verdict.status, 'indeterminate');
});

function qualify(ledger, trial, plan, cycle) {
  // Reconstruct against an adjusted plan through a freshly declared parallel capture.
  const rerun = resetTrial(plan);
  const bench = buildBenchEvidence(rerun, { beaconError: 1000n, driftPpm: 1000 });
  registerTrial(ledger, rerun);
  for (const packet of bench.packets) {
    ledger.ingestBench(packet);
  }
  for (const page of rerun.pages.toReversed()) {
    ledger.ingest(page);
  }
  return reconstruct(ledger.snapshot(rerun.captureId)).samples[cycle].latency;
}

test('reviews pin the evidence basis and stay traceable after richer evidence arrives', t => {
  const directory = mkdtempSync(join(tmpdir(), 'strain-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = join(directory, 'evidence.sqlite');
  const trial = resetTrial();
  const bench = buildBenchEvidence(trial, { beaconError: 3n, driftPpm: 1000 });

  const writer = new EvidenceLedger(db, { writable: true });
  registerTrial(writer, trial);
  for (const page of trial.pages.slice(0, 6).toReversed()) {
    writer.ingest(page);
  }
  const first = writer.beginReview(trial.captureId);
  const firstDigest = first.basisDigest;
  const firstVerdict = writer.recordReview(trial.captureId, firstDigest, first.report, '50000');
  assert.equal(firstVerdict.verdict.overall, 'limited');
  assert.equal(firstVerdict.basis.packets.length, 6);

  // Evidence arrives while signing is still open: it must not rewrite the first review.
  for (const packet of bench.packets) {
    writer.ingestBench(packet);
  }
  for (const page of trial.pages.slice(6).toReversed()) {
    writer.ingest(page);
  }
  const storedFirst = writer.review(trial.captureId, 1);
  assert.equal(storedFirst.basisDigest, firstDigest);
  assert.equal(storedFirst.verdict.overall, 'limited');
  assert.deepEqual(storedFirst.basis, firstVerdict.basis);

  const second = writer.beginReview(trial.captureId);
  assert.notEqual(second.basisDigest, firstDigest);
  const secondVerdict = writer.recordReview(trial.captureId, second.basisDigest, second.report, '60000');
  assert.equal(secondVerdict.reviewNo, 2);
  assert.equal(secondVerdict.verdict.overall, 'complete');
  assert.deepEqual(secondVerdict.verdict.timing.latencyCounts, { within: 4, exceeded: 0, indeterminate: 0 });
  assert.equal(writer.listReviews(trial.captureId).length, 2);

  // The archived raw bytes behind review one can still be replayed packet by packet.
  const basisPacket = firstVerdict.basis.packets[0];
  const bytes = writer.rawPage(trial.captureId, basisPacket.packet);
  assert.equal(decodePage(bytes).sha, basisPacket.hash);
  writer.close();
});

test('a review cannot be recorded against a basis that changed before the write', t => {
  const ledger = inMemory(t);
  const trial = resetTrial();
  const bench = buildBenchEvidence(trial, { beaconError: 3n, driftPpm: 1000 });
  archiveReset(ledger, trial, bench);
  const opened = ledger.beginReview(trial.captureId);
  // Tamper with the basis digest to simulate a stale signing attempt.
  assert.throws(
    () => ledger.recordReview(trial.captureId, '0'.repeat(64), opened.report, null),
    /archive changed before the review could be recorded/);
});
