import { decodePage } from '../capture/page.js';
import { encodeBenchPacket } from '../capture/bench.js';
import { LIMITS, enforce, safeInteger } from '../contracts.js';

function positiveBigInt(value, name) {
  enforce(typeof value === 'bigint' && value > 0n, name + ' must be a positive bigint');
  return value;
}

function nonNegativeBigInt(value, name) {
  enforce(typeof value === 'bigint' && value >= 0n, name + ' must be a non-negative bigint');
  return value;
}

// Builds bench evidence from a real laboratory run. The bench keeps its own clock and observes the
// board's scale only at sparse synchronization beacons, each with a measurement error.
export function buildBenchEvidence(trial, options = {}) {
  const packetSize = safeInteger(options.packetSize ?? 64, 1, LIMITS.benchPacketRecords, 'bench packet size');
  const records = trial.pages.flatMap(page => decodePage(page).records);
  const segments = segmentBounds(trial, records);
  const driftPpm = safeInteger(options.driftPpm ?? 0, 0, 1_000_000, 'bench drift allowance');
  const beaconSequences = new Set((options.beaconSequences ?? defaultBeaconSequences(records, segments))
    .map(sequence => safeInteger(sequence, 1, LIMITS.captureRecords, 'beacon sequence')));
  const resets = options.resets ?? trial.resets ?? [];
  const tickStep = positiveBigInt(options.tickStep ?? 10n, 'tick step');
  const benchStep = positiveBigInt(options.benchStep ?? 1000n, 'bench step');
  const beaconError = nonNegativeBigInt(options.beaconError ?? 0n, 'beacon error');
  const stimulusGap = positiveBigInt(options.stimulusGap ?? 6000n, 'stimulus gap');
  const resetGap = positiveBigInt(options.resetGap ?? 12000n, 'reset gap');
  let benchTime = nonNegativeBigInt(options.startBenchTime ?? 0n, 'start bench time');

  const bySequence = new Map(records.map(record => [record.sequence, record]));
  const segmentOfCycle = new Map();
  segments.forEach((segment, index) => {
    for (let cycle = segment.firstCycle; cycle <= segment.lastCycle; cycle++) {
      segmentOfCycle.set(cycle, index);
    }
  });
  const segmentStartTick = segments.map(segment => bySequence.get(segment.firstSequence).tick);
  // The bench origin of a segment is the bench time of its first stimulus, captured as we walk.
  const segmentStartBench = new Array(segments.length);

  const entries = [];
  let sequence = 0;
  for (const sample of trial.plan.samples) {
    const segment = segmentOfCycle.get(sample.cycle);
    if (segmentStartBench[segment] === undefined) {
      segmentStartBench[segment] = benchTime;
    }
    entries.push({ kind: 'stimulus', sequence: ++sequence, benchTime, cycle: sample.cycle });
    benchTime += stimulusGap;

    for (const record of records.filter(item => item.cycle === sample.cycle)) {
      if (!beaconSequences.has(record.sequence)) {
        continue;
      }
      const elapsedTick = record.tick - segmentStartTick[segment];
      const mapped = segmentStartBench[segment] + elapsedTick * benchStep / tickStep;
      entries.push({ kind: 'beacon', sequence: ++sequence, benchTime: mapped, tick: record.tick, error: beaconError });
    }

    if (resets.some(reset => reset.afterCycle === sample.cycle)) {
      entries.push({ kind: 'reset', sequence: ++sequence, benchTime, cycle: sample.cycle });
      benchTime += resetGap;
    }
  }

  enforce(entries.every((entry, index) => index === 0 ||
    entry.benchTime >= entries[index - 1].benchTime), 'generated bench evidence travels backwards in bench time');

  const packets = [];
  for (let start = 0; start < entries.length; start += packetSize) {
    packets.push(encodeBenchPacket({
      captureId: trial.captureId,
      digest: trial.digest,
      packetNo: packets.length + 1,
      entries: entries.slice(start, start + packetSize),
    }));
  }
  return {
    captureId: trial.captureId,
    digest: trial.digest,
    packets,
    entries,
    driftPpm,
    stimulusGap: String(stimulusGap),
  };
}

function defaultBeaconSequences(records, segments) {
  // Two beacons per continuous clock segment: its first and last probe.
  const result = [];
  for (const segment of segments) {
    const first = records.find(record => record.cycle === segment.firstCycle).sequence;
    const last = records.filter(record => record.cycle === segment.lastCycle).at(-1).sequence;
    result.push(first, last);
  }
  return result;
}

function segmentBounds(trial, records) {
  const resetAfter = new Set((trial.resets ?? []).map(reset => reset.afterCycle));
  const bounds = [];
  let current = null;
  for (const sample of trial.plan.samples) {
    if (current === null) {
      current = { firstCycle: sample.cycle, lastCycle: sample.cycle };
    }
    current.lastCycle = sample.cycle;
    if (resetAfter.has(sample.cycle)) {
      bounds.push(current);
      current = null;
    }
  }
  if (current) {
    bounds.push(current);
  }
  const firstByCycle = new Map();
  for (const record of records) {
    if (!firstByCycle.has(record.cycle)) {
      firstByCycle.set(record.cycle, record.sequence);
    }
  }
  for (const bound of bounds) {
    bound.firstSequence = firstByCycle.get(bound.firstCycle);
  }
  enforce(bounds.every(bound => bound.firstSequence !== undefined),
    'cannot locate the start of a reset segment');
  return bounds;
}
