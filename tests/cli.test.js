import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
