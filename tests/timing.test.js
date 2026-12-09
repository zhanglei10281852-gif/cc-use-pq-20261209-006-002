import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { decodeBenchPacket, encodeBenchPacket, maxBenchPacketBytes } from '../src/capture/bench.js';
import { buildClockModel, qualifyLatency, validateProbeOrdering } from '../src/analysis/timing.js';
import { parsePlan } from '../src/contracts.js';
import { runTrial } from './helpers.js';

function stimulus(sequence, cycle, benchTime) {
  return { kind: 'stimulus', sequence, benchTime: BigInt(benchTime), cycle };
}

function beacon(sequence, benchTime, tick, error = 0n) {
  return { kind: 'beacon', sequence, benchTime: BigInt(benchTime), tick: BigInt(tick), error: BigInt(error) };
}

function reset(sequence, cycle, benchTime) {
  return { kind: 'reset', sequence, benchTime: BigInt(benchTime), cycle };
}

const plan = {
  trial: 'clock',
  initial: 0,
  timing: { limit: '1000', driftPpm: 0 },
  samples: [
    { key: 'a', cycle: 0, raw: 1, valid: 1, limit: '1000' },
    { key: 'b', cycle: 1, raw: 2, valid: 1, limit: '1000' },
  ],
};

test('bench packet envelope round trips and rejects damaged bytes', () => {
  const trial = runTrial();
  const entries = [
    stimulus(1, 0, '100'),
    beacon(2, '110', '1000', '5'),
    reset(3, 0, '200'),
    stimulus(4, 1, '300'),
  ];
  const bytes = encodeBenchPacket({ captureId: trial.captureId, digest: trial.digest, packetNo: 1, entries });
  const decoded = decodeBenchPacket(bytes);
  assert.equal(decoded.captureId, trial.captureId);
  assert.equal(decoded.packetNo, 1);
  assert.equal(decoded.sha.length, 64);
  assert.deepEqual(decoded.entries, entries);
  assert.deepEqual(encodeBenchPacket({
    captureId: trial.captureId, digest: trial.digest, packetNo: 1, entries: decoded.entries,
  }), bytes);

  assert.throws(() => decodeBenchPacket(bytes.subarray(0, -1)), /bench packet length/);
  assert.throws(() => decodeBenchPacket(Buffer.alloc(maxBenchPacketBytes + 1)), /oversized/);
  const corrupt = Buffer.from(bytes);
  corrupt[40] ^= 1;
  assert.throws(() => decodeBenchPacket(corrupt), /checksum mismatch/);
  const forged = Buffer.from(bytes);
  forged.writeUInt32LE(99, 60);
  forged.writeUInt32LE(crc32(forged.subarray(0, -4)), forged.length - 4);
  assert.throws(() => decodeBenchPacket(forged), /first entry sequence/);
});

test('bench entries must stay ordered in sequence and bench time', () => {
  const trial = runTrial();
  const base = { captureId: trial.captureId, digest: trial.digest, packetNo: 1 };
  assert.throws(() => encodeBenchPacket({ ...base, entries: [
    beacon(2, 100n, 10n), beacon(1, 200n, 20n),
  ] }), /nonconsecutive bench entry sequence/);
  assert.throws(() => encodeBenchPacket({ ...base, entries: [
    stimulus(1, 0, 200n), stimulus(2, 1, 100n),
  ] }), /bench time goes backwards/);
  // Tick monotonicity across beacons is a cross-entry rule checked against the reset segments.
  const entries = [beacon(1, 100n, 20n), beacon(2, 200n, 10n)];
  const bytes = encodeBenchPacket({ ...base, entries });
  assert.throws(() => buildClockModel(decodeBenchPacket(bytes).entries, plan),
    /beacons within one clock segment must advance on both clocks/);
});

test('latency is qualified only when the whole proven interval lies on one side of the limit', () => {
  const entries = [
    stimulus(1, 0, 1000n),
    beacon(2, 1100n, 100n, 10n),
    beacon(3, 2100n, 1100n, 10n),
  ];
  const model = buildClockModel(entries, plan);
  // End tick 600 maps to bench 1600, error band +/-10 -> latency interval [590, 610].
  assert.deepEqual(qualifyLatency(model, 0, 600n, 1000n).status, 'within');
  assert.deepEqual(qualifyLatency(model, 0, 600n, 600n).status, 'indeterminate');
  assert.deepEqual(qualifyLatency(model, 0, 600n, 500n).status, 'exceeded');
  const qualified = qualifyLatency(model, 0, 600n, 1000n);
  assert.deepEqual(qualified.interval, { low: '590', high: '610' });
});

test('missing stimulus, missing beacons and extrapolation all yield indeterminate, never a verdict', () => {
  const entries = [
    beacon(1, 1100n, 100n, 0n),
    beacon(2, 2100n, 1100n, 0n),
  ];
  const model = buildClockModel(entries, plan);
  assert.match(qualifyLatency(model, 0, 600n, 1000n).reason, /stimulus/);
  const withStimulus = buildClockModel([stimulus(1, 0, 1000n), ...entries], plan);
  assert.match(qualifyLatency(withStimulus, 0, 1200n, 1000n).reason, /bracketing beacon/);
  assert.match(qualifyLatency(withStimulus, 0, 50n, 1000n).reason, /bracketing beacon/);
});

test('beacon rate pairs that disagree beyond the drift allowance are rejected', () => {
  const entries = [
    stimulus(1, 0, 0n),
    beacon(2, 100n, 100n, 0n),
    beacon(3, 200n, 200n, 0n),
    // 200 bench units over 100 ticks is twice the prior 1:1 rate; 1000 ppm cannot cover it.
    beacon(4, 400n, 300n, 0n),
  ];
  assert.throws(() => buildClockModel(entries, plan), /beyond the allowed instrument drift/);
  const loose = { ...plan, timing: { limit: '1000', driftPpm: 1_000_000 } };
  assert.doesNotThrow(() => buildClockModel(entries, loose));
});

test('probe ordering is monotonic inside a segment but tolerates low ticks after a reset', () => {
  const resets = [{ cycle: 1, benchTime: 5000n }];
  assert.doesNotThrow(() => validateProbeOrdering([
    { sequence: 1, cycle: 0, tick: 1000n },
    { sequence: 2, cycle: 1, tick: 2000n },
    { sequence: 3, cycle: 2, tick: 100n },
    { sequence: 4, cycle: 3, tick: 200n },
  ], resets));
  assert.throws(() => validateProbeOrdering([
    { sequence: 1, cycle: 2, tick: 200n },
    { sequence: 2, cycle: 3, tick: 100n },
  ], resets), /tick goes backwards inside a continuous clock segment/);
  assert.throws(() => validateProbeOrdering([
    { sequence: 1, cycle: 3, tick: 100n },
    { sequence: 2, cycle: 2, tick: 200n },
  ], resets), /cycle goes backwards/);
});

test('plans validate the timing limit, drift allowance and per-sample overrides', () => {
  const good = { trial: 't', initial: 0, timing: { limit: '100', driftPpm: 10 },
    samples: [{ key: 'a', raw: 1, valid: 1, limit: '50' }] };
  const parsed = parsePlan(good);
  assert.equal(parsed.timing.limit, '100');
  assert.equal(parsed.samples[0].limit, '50');
  assert.throws(() => parsePlan({ ...good, timing: { limit: 100 } }), /decimal string/);
  assert.throws(() => parsePlan({ ...good, timing: { limit: '18446744073709551616' } }), /64-bit range/);
  assert.throws(() => parsePlan({ ...good, timing: { limit: '1', driftPpm: -1 } }), /drift allowance/);
  assert.throws(() => parsePlan({ ...good, timing: { limit: '1', driftPpm: 1_000_001 } }), /drift allowance/);
  assert.throws(() => parsePlan({ ...good, timing: 'nope' }), /timing must be an object/);
});

test('a reset marker must agree with the stimulus ordering around its boundary', () => {
  const entries = [
    stimulus(1, 0, 1000n),
    stimulus(2, 1, 2000n),
    // Reset claims cycle 0 already happened at bench time 500, before its stimulus at 1000.
    reset(3, 0, 500n),
  ];
  assert.throws(() => buildClockModel(entries, plan), /reset boundary/);
});

test('two resets must advance in both bench time and cycle', () => {
  const entries = [
    reset(1, 0, 1000n),
    reset(2, 0, 2000n),
  ];
  assert.throws(() => buildClockModel(entries, plan), /reset markers/);
});
