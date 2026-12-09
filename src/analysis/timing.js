import { DRIFT_SCALE, enforce, u64Text } from '../contracts.js';

function floorDiv(value, denominator) {
  return value / denominator;
}

function ceilDiv(value, denominator) {
  return (value + denominator - 1n) / denominator;
}

export function segmentForCycle(cycle, resets) {
  let segment = 0;
  for (const reset of resets) {
    if (reset.cycle < cycle) {
      segment++;
    }
  }
  return segment;
}

export function segmentForBenchTime(benchTime, resets) {
  let segment = 0;
  for (const reset of resets) {
    enforce(benchTime !== reset.benchTime, 'bench observation lands exactly on a reset instant');
    if (benchTime > reset.benchTime) {
      segment++;
    }
  }
  return segment;
}

export function validateBenchEntries(entries, sampleCount) {
  const stimuli = entries.filter(entry => entry.kind === 'stimulus');
  const beacons = entries.filter(entry => entry.kind === 'beacon');
  const resets = entries.filter(entry => entry.kind === 'reset').sort((a, b) =>
    a.benchTime === b.benchTime ? 0 : a.benchTime < b.benchTime ? -1 : 1);

  const stimulusCycles = new Set();
  let previousStimulus;
  for (const stimulus of stimuli) {
    enforce(stimulus.cycle >= 0 && stimulus.cycle < sampleCount,
      'stimulus cycle is outside the trial plan');
    enforce(!stimulusCycles.has(stimulus.cycle), 'duplicate stimulus marker for cycle ' + stimulus.cycle);
    stimulusCycles.add(stimulus.cycle);
    if (previousStimulus) {
      enforce(stimulus.cycle > previousStimulus.cycle && stimulus.benchTime > previousStimulus.benchTime,
        'stimulus markers are not in cycle and bench time order');
    }
    previousStimulus = stimulus;
  }

  let previousReset;
  for (const reset of resets) {
    enforce(reset.cycle >= 0 && reset.cycle < sampleCount, 'reset cycle is outside the trial plan');
    if (previousReset) {
      enforce(reset.benchTime > previousReset.benchTime && reset.cycle > previousReset.cycle,
        'reset markers are not in time and cycle order');
    }
    previousReset = reset;
  }

  for (const reset of resets) {
    for (const stimulus of stimuli) {
      const beforeReset = stimulus.cycle <= reset.cycle;
      enforce(beforeReset === (stimulus.benchTime < reset.benchTime),
        'stimulus marker disagrees with the reset boundary at cycle ' + stimulus.cycle);
    }
  }

  const bySegment = Array.from({ length: resets.length + 1 }, () => []);
  for (const beacon of beacons) {
    const segment = segmentForBenchTime(beacon.benchTime, resets);
    const same = bySegment[segment];
    const previous = same.at(-1);
    if (previous) {
      enforce(beacon.benchTime > previous.benchTime && beacon.tick > previous.tick,
        'beacons within one clock segment must advance on both clocks');
    }
    same.push(beacon);
  }

  return { stimuli, beacons, resets, bySegment };
}

// Events are probe rows ordered by capture sequence. Cycle order is global; tick order only holds
// inside the continuous clock segment opened by the most recent thermal reset.
export function validateProbeOrdering(events, resets) {
  let previous;
  for (const event of events) {
    if (previous) {
      enforce(event.cycle >= previous.cycle, 'cycle goes backwards across evidence at sequence ' + event.sequence);
      if (segmentForCycle(event.cycle, resets) === segmentForCycle(previous.cycle, resets)) {
        enforce(event.tick >= previous.tick,
          'tick goes backwards inside a continuous clock segment at sequence ' + event.sequence);
      }
    }
    previous = event;
  }
}

function rateWithinDrift(rate, other, driftPpm) {
  // Rates are bench/tick rationals. Compare |r1 - r2| against the larger rate times the drift
  // fraction, entirely with cross products so no floating point is involved.
  const left = rate.bench * other.tick;
  const right = other.bench * rate.tick;
  if (left === right) {
    return true;
  }
  const larger = left > right ? left : right;
  const smaller = left > right ? right : left;
  return (larger - smaller) * DRIFT_SCALE <= larger * BigInt(driftPpm);
}

function pairRate(first, second) {
  return { bench: second.benchTime - first.benchTime, tick: second.tick - first.tick };
}

function mapWithPair(first, second, tick, driftPpm) {
  const spanTick = second.tick - first.tick;
  const spanBench = second.benchTime - first.benchTime;
  const drift = spanBench * BigInt(driftPpm) / DRIFT_SCALE;
  const elapsedTick = tick - first.tick;
  const low = first.benchTime - first.error +
    floorDiv(elapsedTick * (spanBench - drift), spanTick);
  const high = first.benchTime + first.error +
    ceilDiv(elapsedTick * (spanBench + drift), spanTick);
  return { low, high };
}

export function buildClockModel(entries, plan) {
  const { stimuli, resets, bySegment } = validateBenchEntries(entries, plan.samples.length);
  const stimuliByCycle = new Map(stimuli.map(stimulus => [stimulus.cycle, stimulus]));
  const driftPpm = plan.timing.driftPpm;

  for (const segmentBeacons of bySegment) {
    let previousRate = null;
    for (let index = 1; index < segmentBeacons.length; index++) {
      const rate = pairRate(segmentBeacons[index - 1], segmentBeacons[index]);
      if (previousRate && !rateWithinDrift(rate, previousRate, driftPpm)) {
        throw new Error('beacon pair rates disagree beyond the allowed instrument drift');
      }
      previousRate = rate;
    }
  }

  return {
    resets,
    stimuliByCycle,
    driftPpm,
    mapTick(cycle, tick) {
      const segment = segmentForCycle(cycle, resets);
      const segmentBeacons = bySegment[segment];
      let interval = null;
      for (let index = 1; index < segmentBeacons.length; index++) {
        const first = segmentBeacons[index - 1];
        const second = segmentBeacons[index];
        if (tick < first.tick || tick > second.tick) {
          continue;
        }
        const candidate = mapWithPair(first, second, tick, driftPpm);
        if (!interval) {
          interval = candidate;
        } else {
          interval = {
            low: candidate.low > interval.low ? candidate.low : interval.low,
            high: candidate.high < interval.high ? candidate.high : interval.high,
          };
        }
      }
      if (interval && interval.low > interval.high) {
        return null;
      }
      return interval;
    },
  };
}

export function qualifyLatency(model, cycle, endTick, limitInput) {
  if (limitInput === null || limitInput === undefined) {
    return null;
  }
  const limit = u64Text(limitInput, 'response time limit');
  if (!model) {
    return { status: 'indeterminate', reason: 'no bench clock evidence has been archived' };
  }
  const stimulus = model.stimuliByCycle.get(cycle);
  if (!stimulus) {
    return { status: 'indeterminate', reason: 'no bench stimulus marker for this cycle' };
  }
  if (endTick === undefined || endTick === null) {
    return { status: 'indeterminate', reason: 'invocation has no established end probe' };
  }
  const mapped = model.mapTick(cycle, endTick);
  if (!mapped) {
    return { status: 'indeterminate', reason: 'no bracketing beacon evidence in this clock segment' };
  }
  const low = mapped.low - stimulus.benchTime;
  const high = mapped.high - stimulus.benchTime;
  if (high < 0n) {
    return { status: 'indeterminate', reason: 'mapped response precedes its stimulus' };
  }
  const interval = { low: String(low < 0n ? 0n : low), high: String(high) };
  if (high <= limit) {
    return { status: 'within', interval, limit: String(limit) };
  }
  if (low > limit) {
    return { status: 'exceeded', interval, limit: String(limit) };
  }
  return { status: 'indeterminate', interval, limit: String(limit),
    reason: 'the proven latency range crosses the response limit' };
}
