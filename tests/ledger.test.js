import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { decodePage, encodePage } from '../src/capture/page.js';
import { EvidenceLedger } from '../src/capture/ledger.js';
import { loadTrial, registerTrial, runTrial } from './helpers.js';

function inMemory(t) {
  const ledger = new EvidenceLedger(':memory:', { writable: true });
  t.after(() => ledger.close());
  return ledger;
}

test('after an interrupted import the operator can reopen, retry and inspect raw pages', t => {
  const directory = mkdtempSync(join(tmpdir(), 'strain-ledger-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'evidence.sqlite');
  const trial = runTrial();
  const opened = new EvidenceLedger(path, { writable: true });
  try {
    registerTrial(opened, trial);
    const lastPage = trial.pages.at(-1);
    const last = opened.ingest(lastPage);
    assert.equal(last.status, 'accepted');
    assert.equal(opened.snapshot(trial.captureId).capture.status, 'open');
    assert.deepEqual(opened.rawPage(trial.captureId, last.pageNo), lastPage);
  } finally {
    opened.close();
  }

  const resumed = new EvidenceLedger(path, { writable: true });
  try {
    assert.equal(resumed.ingest(trial.pages.at(-1)).inserted, 0);
    for (const page of trial.pages.slice(0, -1)) {
      assert.equal(resumed.ingest(page).status, 'accepted');
    }
    assert.equal(resumed.seal(trial.captureId, trial.lastSequence).lastSequence, trial.lastSequence);
  } finally {
    resumed.close();
  }

  const verify = new EvidenceLedger(path);
  try {
    const snapshot = verify.snapshot(trial.captureId);
    const page = decodePage(trial.pages[0]);
    assert.equal(snapshot.capture.status, 'sealed');
    assert.equal(snapshot.events.length, trial.lastSequence);
    assert.equal(snapshot.artifact.digest, trial.digest);
    assert.equal(snapshot.events[0].tick, page.records[0].tick);
    assert.equal(snapshot.events.at(-1).sequence, trial.lastSequence);
    assert.deepEqual(verify.evidence(trial.captureId, 1), [{
      pageNo: 1,
      sha: page.sha,
      record: page.records[0],
    }]);
  } finally {
    verify.close();
  }
});

test('overlap retains both source pages and admits matching duplicate probe rows once', t => {
  const ledger = inMemory(t);
  const trial = runTrial();
  registerTrial(ledger, trial);
  const a = decodePage(trial.pages[0]);
  const b = decodePage(trial.pages[1]);
  const overlap = encodePage({ ...a, pageNo: 100, records: [a.records.at(-1), ...b.records.slice(0, 2)] });
  assert.equal(ledger.ingest(overlap).inserted, 3);
  assert.equal(ledger.ingest(a.bytes).inserted, a.records.length - 1);
  assert.equal(ledger.ingest(b.bytes).inserted, b.records.length - 2);

  const sequence = a.records.at(-1).sequence;
  const sources = ledger.evidence(trial.captureId, sequence);
  assert.deepEqual(sources.map(source => source.pageNo), [1, 100]);
  assert.equal(sources[0].record.tick, sources[1].record.tick);
  assert.deepEqual(sources[0].record, sources[1].record);
  assert.notEqual(sources[0].sha, sources[1].sha);
  assert.equal(ledger.snapshot(trial.captureId).events.length, a.records.length + b.records.length);
});

test('conflicting overlap rolls back an entire new page and its earlier nonconflicting records', t => {
  const ledger = inMemory(t);
  const trial = runTrial();
  registerTrial(ledger, trial);
  const a = decodePage(trial.pages[0]);
  const b = decodePage(trial.pages[1]);
  ledger.ingest(b.bytes);
  const firstOfB = b.records[0];
  const conflict = encodePage({
    ...a,
    pageNo: 70,
    records: [...a.records, { ...firstOfB, value: firstOfB.value + 1 }],
  });
  assert.throws(() => ledger.ingest(conflict), /conflicting evidence at sequence 7/);
  assert.equal(ledger.snapshot(trial.captureId).events.length, b.records.length);
  assert.deepEqual(ledger.evidence(trial.captureId, 1), []);
  assert.throws(() => ledger.rawPage(trial.captureId, 70), /absent/);
  const correct = encodePage({ ...a, pageNo: 70, records: [...a.records, firstOfB] });
  assert.equal(ledger.ingest(correct).inserted, a.records.length);
  assert.equal(ledger.evidence(trial.captureId, 7).length, 2);
});

test('cross-page clock and cycle contradictions are rejected in either transport order', t => {
  const ledger = inMemory(t);
  const trial = runTrial();
  registerTrial(ledger, trial);
  const first = decodePage(trial.pages[0]);
  const second = decodePage(trial.pages[1]);
  const wrong = encodePage({ ...second, records: second.records.map(record => ({ ...record, tick: 4n })) });
  ledger.ingest(first.bytes);
  assert.throws(() => ledger.ingest(wrong), /backwards from earlier evidence/);
  assert.equal(ledger.ingest(second.bytes).status, 'accepted');

  const other = runTrial();
  registerTrial(ledger, other);
  const early = decodePage(other.pages[0]);
  const late = decodePage(other.pages[1]);
  const wrongEarly = encodePage({ ...early, records: early.records.map(row => ({ ...row, cycle: 2 })) });
  ledger.ingest(late.bytes);
  assert.throws(() => ledger.ingest(wrongEarly), /advances beyond later evidence/);
  assert.equal(ledger.ingest(early.bytes).inserted, early.records.length);
});

test('build, identity and original bytes remain pinned after sealing', t => {
  const ledger = inMemory(t);
  const reference = runTrial();
  const candidate = runTrial('candidate', { captureId: reference.captureId });
  registerTrial(ledger, reference);
  ledger.register(candidate.binary);
  assert.throws(() => ledger.declare(reference.captureId, candidate.digest, reference.plan), /conflicts/);
  assert.throws(() => ledger.declare(reference.captureId, reference.digest, { ...reference.plan, initial: 1 }), /conflicts/);
  assert.throws(() => ledger.ingest(candidate.pages[0]), /build does not match/);

  const original = decodePage(reference.pages[0]);
  ledger.ingest(original.bytes);
  assert.throws(() => ledger.seal(reference.captureId, 4), /excludes archived/);
  assert.equal(ledger.seal(reference.captureId, reference.lastSequence).status, 'sealed');
  assert.equal(ledger.seal(reference.captureId, reference.lastSequence).status, 'sealed');
  assert.throws(() => ledger.seal(reference.captureId, reference.lastSequence + 1), /different ending sequence/);
  assert.equal(ledger.ingest(original.bytes).status, 'duplicate');
  const changedPage = encodePage({ ...original, records: original.records.slice(1) });
  assert.throws(() => ledger.ingest(changedPage), /holds different evidence/);
  assert.throws(() => ledger.ingest(reference.pages[1]), /sealed capture/);
  assert.equal(ledger.snapshot(reference.captureId).events.length, original.records.length);
  assert.equal(ledger.declare(reference.captureId, reference.digest, reference.plan).status, 'sealed');
});

test('records with unrecognized offsets or cycles outside the declared plan cannot be archived', t => {
  const ledger = inMemory(t);
  const trial = runTrial();
  registerTrial(ledger, trial);
  const page = decodePage(trial.pages[0]);
  const record = page.records[0];
  const offset = encodePage({ ...page, records: [{ ...record, offset: 8 }] });
  const cycle = encodePage({ ...page, records: [{ ...record, cycle: trial.plan.samples.length }] });
  assert.throws(() => ledger.ingest(offset), /does not identify a probe call/);
  assert.throws(() => ledger.ingest(cycle), /outside the trial plan/);
  assert.equal(loadTrial(ledger, trial).events.length, trial.lastSequence);
});
