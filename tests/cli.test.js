import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlan } from '../src/contracts.js';
import { captureTrial } from '../src/lab/capture.js';
import { buildBenchEvidence } from '../src/lab/bench.js';
import { laboratoryPlan } from '../src/lab/specimens.js';

const cli = fileURLToPath(new URL('../bin/strain-probe.js', import.meta.url));

function invoke(...args) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function command(...args) {
  const result = invoke(...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('the released CLI records, restores and queries a complete evidence bundle', t => {
  const directory = mkdtempSync(join(tmpdir(), 'strain-cli-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const plan = join(directory, 'plan.json');
  const bundle = join(directory, 'bundle');
  const archive = join(directory, 'evidence.sqlite');
  writeFileSync(plan, JSON.stringify(laboratoryPlan()));
  const recording = command('record', 'reference', plan, bundle, '16');
  assert.equal(recording.pages, 3);
  const manifest = JSON.parse(readFileSync(join(bundle, 'capture.json'), 'utf8'));
  assert.deepEqual(recording, manifest);
  const binary = join(bundle, recording.program);
  assert.equal(command('inspect', binary).digest, recording.build);

  const declared = command('declare', archive, recording.captureId, binary, join(bundle, recording.plan));
  assert.equal(declared.status, 'open');
  const pages = readdirSync(bundle).filter(name => name.endsWith('.spg')).reverse();
  for (const page of pages) {
    assert.equal(command('ingest', archive, join(bundle, page)).status, 'accepted');
  }
  const closed = command('seal', archive, recording.captureId, String(recording.lastSequence));
  assert.equal(closed.status, 'sealed');
  const report = command('report', archive, recording.captureId);
  assert.equal(report.overall, 'complete');
  assert.equal(report.samples.find(sample => sample.key === 'rise').result, 1);
  const receipt = command('evidence', archive, recording.captureId, '1');
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0].pageNo, 1);
  assert.equal(typeof receipt[0].record.tick, 'string');
  assert.match(receipt[0].sha, /^[a-f0-9]{64}$/);

  const exported = join(directory, 'download.spg');
  const exportReceipt = command('page', archive, recording.captureId, '1', exported);
  const original = readFileSync(join(bundle, 'page-0001.spg'));
  assert.equal(exportReceipt.bytes, original.length);
  assert.deepEqual(readFileSync(exported), original);
  const overwrite = invoke('page', archive, recording.captureId, '1', exported);
  assert.equal(overwrite.status, 1);
  assert.match(overwrite.stderr, /EEXIST/);
  assert.deepEqual(readFileSync(exported), original);
});

test('CLI demo uses live specimens and distinguishes established and unavailable findings', () => {
  const demo = command('demo');
  assert.equal(demo.comparison.summary.firstControlChange, 'fall');
  assert.equal(demo.comparison.summary.firstResultChange, 'ramp');
  assert.equal(demo.limitedComparison.summary.unavailable, 1);
  assert.equal(demo.limitedComparison.summary.completeComparison, false);
  assert.deepEqual(demo.limited.gaps, [{ from: 19, to: 24 }]);
  assert.equal(demo.proof[0].record.value, 13);
  assert.equal(invoke('sea', 'x').status, 1);
  assert.match(invoke('--help').stdout, /declare ARCHIVE/);
});

test('bench packets, timed reports and immutable reviews work through the CLI', t => {
  const directory = mkdtempSync(join(tmpdir(), 'strain-cli-bench-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const archive = join(directory, 'evidence.sqlite');
  const plan = parsePlan({
    trial: 'cli-reset', initial: 0,
    timing: { limit: '20000', driftPpm: 0 },
    samples: [
      { key: 'a', raw: 5, valid: 1 }, { key: 'b', raw: 25, valid: 1 },
      { key: 'c', raw: 17, valid: 1 }, { key: 'd', raw: 9, valid: 1 },
    ],
  });
  let tick = 10000n;
  let lastCycle = -1;
  const trial = captureTrial('candidate', plan, {
    pageSize: 3,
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
  const bench = buildBenchEvidence(trial, { beaconError: 7n, driftPpm: 0 });
  const binary = join(directory, 'probe.wasm');
  writeFileSync(binary, trial.binary);
  const planPath = join(directory, 'plan.json');
  writeFileSync(planPath, JSON.stringify({
    trial: plan.trial,
    initial: plan.initial,
    timing: { limit: plan.timing.limit, driftPpm: plan.timing.driftPpm },
    samples: plan.samples.map(({ key, raw, valid }) => ({ key, raw, valid })),
  }));

  command('declare', archive, trial.captureId, binary, planPath);
  bench.packets.forEach((packet, index) => {
    const path = join(directory, 'bench-' + index + '.sbn');
    writeFileSync(path, packet);
    assert.equal(command('bench', archive, path).status, 'accepted');
    assert.equal(command('bench', archive, path).status, 'duplicate');
  });
  trial.pages.toReversed().forEach(page => {
    const path = join(directory, 'page-' + Math.random().toString(36).slice(2) + '.spg');
    writeFileSync(path, page);
    command('ingest', archive, path);
  });

  const report = command('report', archive, trial.captureId);
  assert.equal(report.timing.resets.length, 1);
  assert.deepEqual(report.timing.latencyCounts, { within: 4, exceeded: 0, indeterminate: 0 });
  assert.equal(report.samples[2].stateLink, 'observed');

  const review = command('review', archive, trial.captureId, '99999');
  assert.equal(review.reviewNo, 1);
  assert.match(review.basisDigest, /^[a-f0-9]{64}$/);
  assert.equal(review.verdict.timing.latencyCounts.within, 4);
  const listed = command('reviews', archive, trial.captureId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].basisDigest, review.basisDigest);

  const beaconEntry = bench.entries.find(entry => entry.kind === 'beacon');
  const evidence = command('bench-evidence', archive, trial.captureId, String(beaconEntry.sequence));
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].entry.kind, 'beacon');
  assert.equal(evidence[0].entry.error, '7');

  const packetOut = join(directory, 'exported.sbn');
  const packetReceipt = command('packet', archive, trial.captureId, '1', packetOut);
  assert.deepEqual(readFileSync(packetOut), bench.packets[0]);
  assert.equal(packetReceipt.bytes, bench.packets[0].length);
  assert.equal(invoke('packet', archive, trial.captureId, '1', packetOut).status, 1);

  const audit = command('audit', archive, trial.captureId);
  assert.equal(audit.benchPackets, bench.packets.length);
  assert.equal(audit.benchEntries, bench.entries.length);
});
