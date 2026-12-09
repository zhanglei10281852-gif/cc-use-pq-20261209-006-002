import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { verifyHandoff, writeHandoff } from '../src/capture/handoff.js';
import { EvidenceLedger } from '../src/capture/ledger.js';
import { loadTrial, registerTrial, runTrial } from './helpers.js';

function setup(t) {
  const folder = mkdtempSync(join(tmpdir(), 'strain-handoff-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const archive = join(folder, 'archive.sqlite');
  return { archive, bundle: join(folder, 'bundle') };
}

test('a sealed incomplete capture can be audited and independently verified from original files', t => {
  const { archive, bundle } = setup(t);
  const trial = runTrial('candidate');
  const ledger = new EvidenceLedger(archive, { writable: true });
  let receipt;
  try {
    loadTrial(ledger, trial, trial.pages.filter((_page, index) => index !== 3));
    const audit = ledger.audit(trial.captureId);
    assert.equal(audit.status, 'sealed');
    assert.equal(audit.records, trial.lastSequence - 6);
    assert.deepEqual(audit.gaps, [{ from: 19, to: 24 }]);
    receipt = writeHandoff(ledger, trial.captureId, bundle);
  } finally {
    ledger.close();
  }
  const restored = verifyHandoff(bundle, receipt.manifestDigest);
  assert.equal(restored.coverage, 'limited');
  assert.equal(restored.report.samples[3].status, 'missing');
  assert.equal(restored.report.samples[5].result, 1);
  assert.equal(restored.report.samples[0].observed[0].pageNo, 1);
  assert.deepEqual(restored.gaps, receipt.gaps);
  assert.throws(() => verifyHandoff(bundle, '0'.repeat(64)), /manifest digest mismatch/);

  const path = join(bundle, 'page-0001.spg');
  const bytes = readFileSync(path);
  bytes[90] ^= 1;
  writeFileSync(path, bytes);
  assert.throws(() => verifyHandoff(bundle, receipt.manifestDigest), /checksum mismatch/);
});

test('audit catches a corrupted indexed value and refuses to hand it off', t => {
  const { archive, bundle } = setup(t);
  const trial = runTrial();
  const writer = new EvidenceLedger(archive, { writable: true });
  try {
    registerTrial(writer, trial);
    assert.throws(() => writeHandoff(writer, trial.captureId, bundle), /requires sealed evidence/);
    loadTrial(writer, trial);
  } finally {
    writer.close();
  }

  const sqlite = new DatabaseSync(archive);
  try {
    sqlite.prepare('UPDATE events SET value = value + 1 WHERE capture = ? AND sequence = 2').run(trial.captureId);
  } finally {
    sqlite.close();
  }
  const reader = new EvidenceLedger(archive);
  try {
    assert.throws(() => reader.audit(trial.captureId), /index disagrees with raw evidence at sequence 2/);
    assert.throws(() => writeHandoff(reader, trial.captureId, bundle), /index disagrees/);
  } finally {
    reader.close();
  }
});
