import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { inspectWasm } from '../src/artifact/catalog.js';
import { WasmReader } from '../src/artifact/wasm-reader.js';
import { decodePage, encodePage, maxPageBytes } from '../src/capture/page.js';
import { roles, sha256 } from '../src/contracts.js';
import { specimen } from '../src/lab/specimens.js';
import { oneSample, runTrial } from './helpers.js';

test('build-specific IDs lead to actual call opcodes inside the right functions', () => {
  const reference = specimen('reference');
  const referenceInfo = inspectWasm(reference);
  const candidate = specimen('candidate');
  const candidateInfo = inspectWasm(candidate);

  assert.equal(referenceInfo.digest, sha256(reference));
  assert.equal(candidateInfo.digest, sha256(candidate));
  assert.notEqual(referenceInfo.digest, candidateInfo.digest);
  assert.equal(referenceInfo.entry, 2);
  assert.equal(referenceInfo.functionCount, 2);
  assert.equal(referenceInfo.callEdges.length, 1);
  assert.equal(referenceInfo.callEdges[0].target, 1);
  assert.equal(referenceInfo.callEdges[0].functionIndex, 2);
  assert.deepEqual(referenceInfo.sites.map(site => site.role).sort(), roles.toSorted());

  for (const site of referenceInfo.sites) {
    const moved = candidateInfo.sites.find(other => other.role === site.role);
    assert.equal(reference[site.offset], 0x10);
    assert.equal(reference[site.offset + 1], 0);
    assert.equal(candidate[moved.offset], 0x10);
    assert.equal(candidate[moved.offset + 1], 0);
    assert.notEqual(site.offset, moved.offset);
    assert.notEqual(site.label, moved.label);
    assert.equal(site.functionIndex, moved.functionIndex);
  }
});

test('a valid Wasm module with local code but incorrect metadata cannot supply probe addresses', () => {
  const absent = Buffer.from(specimen('reference'));
  const at = absent.indexOf('strain.probes.v1');
  absent[at] ^= 1;
  assert.equal(WebAssembly.validate(absent), true);
  assert.throws(() => inspectWasm(absent), /incomplete probe module/);

  const duplicate = Buffer.from(specimen('reference'));
  const sameSizeRole = duplicate.lastIndexOf('clear');
  duplicate.write('alarm', sameSizeRole, 'ascii');
  assert.equal(WebAssembly.validate(duplicate), true);
  assert.throws(() => inspectWasm(duplicate), /incomplete or repeated/);

  const wrongId = Buffer.from(specimen('reference'));
  const { sites } = inspectWasm(wrongId);
  const call = sites.find(site => site.role === 'begin');
  wrongId[call.offset - 1] = 60;
  assert.equal(WebAssembly.validate(wrongId), true);
  assert.throws(() => inspectWasm(wrongId), /lacks a declared literal ID/);
});

test('artifact inspection rejects truncated ranges and respects signed immediate lengths', () => {
  const binary = specimen('candidate');
  assert.throws(() => inspectWasm(binary.subarray(0, 7)), /range/);
  assert.throws(() => inspectWasm(binary.subarray(0, -1)), /range/);
  assert.throws(() => inspectWasm(Buffer.alloc(262145)), /size limit/);
  assert.throws(() => new WasmReader(Uint8Array.of(0x80)).unsigned(), /truncated/);
  assert.throws(() => new WasmReader(Uint8Array.of(255, 255, 255, 255, 16)).unsigned(), /overflows/);
  assert.throws(() => new WasmReader(Uint8Array.of(128, 128, 128, 128, 8)).signed(), /overflows/);
  assert.equal(new WasmReader(Uint8Array.of(0x7f)).signed(), -1);
  assert.equal(new WasmReader(Uint8Array.of(0x8d, 1)).unsigned(), 141);
  assert.equal(new WasmReader(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 7)).signed(), 2147483647);
  assert.equal(new WasmReader(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x78)).signed(), -2147483648);
});

for (const [title, raw, valid, prior, result, route, retained] of [
  ['trigger boundary', 20, 1, 0, 1, 'alarm', 1],
  ['release boundary', 12, 1, 1, 0, 'clear', 0],
  ['deadband with previous alarm', 19, 1, 1, 1, 'held', 1],
  ['deadband with previous clear', 13, 1, 0, 0, 'held', 0],
  ['disconnected while the alarm was set', 40, 0, 1, -1, 'rejected', 1],
  ['signed low reading', -2147483648, 1, 1, 0, 'clear', 0],
]) {
  test('actual WebAssembly execution captures ' + title, () => {
    const trial = runTrial('reference', { pageSize: 2 }, oneSample(raw, valid, prior));
    const catalog = inspectWasm(trial.binary);
    const sites = new Map(catalog.sites.map(site => [site.offset, site.role]));
    const records = trial.pages.flatMap(page => decodePage(page).records);
    const expectedRoles = valid === 0
      ? ['begin', 'prior', 'quality', route, 'end']
      : ['begin', 'prior', 'quality', 'level', route, 'end'];
    assert.deepEqual(records.map(record => sites.get(record.offset)), expectedRoles);
    assert.deepEqual(records.slice(0, 3).map(record => record.value), [raw, prior, valid]);
    assert.equal(records.at(-1).value, result);
    assert.deepEqual(trial.sampleResults, [{ key: 'sample', result, retainedState: retained }]);
    assert.equal(trial.lastSequence, expectedRoles.length);
    assert.equal(records[0].tick > BigInt(Number.MAX_SAFE_INTEGER), true);
    assert.equal(records.at(-1).tick - records[0].tick, BigInt(expectedRoles.length - 1) * 19n);
  });
}

test('the trace packet round trips at maximum tick and rejects all damaged envelopes', () => {
  const trial = runTrial();
  const original = trial.pages[0];
  const decoded = decodePage(original);
  assert.equal(decoded.captureId, trial.captureId);
  assert.equal(decoded.digest, trial.digest);
  assert.equal(decoded.pageNo, 1);
  assert.equal(decoded.sha, sha256(original));
  assert.deepEqual(encodePage(decoded), original);

  const first = { ...decoded.records[0], tick: 0xffffffffffffffffn };
  const extreme = encodePage({ ...decoded, records: [first] });
  assert.equal(decodePage(extreme).records[0].tick, first.tick);
  assert.throws(() => decodePage(original.subarray(0, -1)), /trace page length/);
  assert.throws(() => decodePage(Buffer.alloc(maxPageBytes + 1)), /oversized/);
  assert.throws(() => decodePage(Buffer.alloc(5)), /truncated/);
  const corrupt = Buffer.from(original);
  corrupt[85] ^= 1;
  assert.throws(() => decodePage(corrupt), /checksum mismatch/);

  const forgedHeader = Buffer.from(original);
  forgedHeader.writeUInt32LE(99, 60);
  forgedHeader.writeUInt32LE(crc32(forgedHeader.subarray(0, -4)), forgedHeader.length - 4);
  assert.throws(() => decodePage(forgedHeader), /first sequence/);
});

test('runtime rejects malformed plans and clocks before publishing a bundle', () => {
  assert.throws(() => runTrial('unknown'), /unknown laboratory specimen/);
  assert.throws(() => runTrial('reference', { pageSize: 0 }), /page size/);
  assert.throws(() => runTrial('reference', {}, oneSample(1, 2)), /quality/);
  assert.throws(() => runTrial('reference', {}, oneSample(42.5)), /raw input/);
  assert.throws(() => runTrial('reference', {}, oneSample(10, 1, -1)), /initial alarm state/);
  const plan = oneSample();
  plan.samples.push({ ...plan.samples[0], raw: 18 });
  assert.throws(() => runTrial('reference', {}, plan), /duplicate sample key/);
  let tick = 30n;
  assert.throws(() => runTrial('reference', { clock: () => tick-- }), /not monotonic/);
  assert.throws(() => runTrial('reference', { clock: () => 30 }), /not monotonic/);
});

test('packet writer requires contiguous sequence order and monotonic local time and cycles', () => {
  const trial = runTrial();
  const page = decodePage(trial.pages[0]);
  const first = page.records[0];
  const second = page.records[1];
  for (const [record, issue] of [
    [{ ...second, sequence: first.sequence }, /nonconsecutive/],
    [{ ...second, sequence: first.sequence + 2 }, /nonconsecutive/],
    [{ ...second, tick: first.tick - 1n }, /tick goes backwards/],
    [{ ...second, offset: 2 }, /offset/],
    [{ ...second, value: 0x80000000 }, /probe value/],
  ]) {
    assert.throws(() => encodePage({ ...page, records: [first, record] }), issue);
  }
  assert.throws(() => encodePage({ ...page, records: [{ ...first, cycle: 1 }, second] }), /cycle goes backwards/);
  assert.throws(() => encodePage({ ...page, records: [] }), /record count/);
});
