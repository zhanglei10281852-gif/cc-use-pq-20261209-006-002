import { outcomes } from '../contracts.js';
import { buildClockModel, qualifyLatency, segmentForCycle } from './timing.js';

const acceptablePaths = [
  ['begin', 'prior', 'quality', 'rejected', 'end'],
  ...['alarm', 'clear', 'held'].map(role => ['begin', 'prior', 'quality', 'level', role, 'end']),
];

function eventReference(event) {
  return {
    sequence: event.sequence,
    offset: event.offset,
    functionIndex: event.functionIndex,
    pageNo: event.pageNo,
    tick: String(event.tick),
    role: event.role,
    value: event.value,
  };
}

function classify(events, sample) {
  if (events.length === 0) {
    return { status: 'missing', issues: ['no probe records'] };
  }
  const observed = events.map(eventReference);
  const common = { observed, firstSequence: events[0].sequence, lastSequence: events.at(-1).sequence };
  const byRole = new Map(events.map(event => [event.role, event]));
  const issues = [];
  if (byRole.size !== events.length) {
    issues.push('duplicate role within one invocation');
  }
  if (byRole.has('begin') && byRole.get('begin').value !== sample.raw) {
    issues.push('observed raw input disagrees with the declared sample');
  }
  if (byRole.has('quality') && byRole.get('quality').value !== sample.valid) {
    issues.push('observed input quality disagrees with the declared sample');
  }
  const prior = byRole.get('prior')?.value;
  if (prior !== undefined && prior !== 0 && prior !== 1) {
    issues.push('recorded incoming alarm state is out of range');
  }
  const candidates = acceptablePaths.filter(path =>
    (sample.valid === 0) === path.includes('rejected') && compatiblePath(path, events));
  if (candidates.length === 0) {
    issues.push('records cannot correspond to a supported invocation path');
  }
  if (issues.length > 0) {
    return { ...common, status: 'inconsistent', issues };
  }

  const observedDecision = events.find(event => Object.hasOwn(outcomes, event.role));
  const end = byRole.get('end')?.value;
  if (end !== undefined && (sample.valid === 0 ? end !== -1 : end !== 0 && end !== 1)) {
    issues.push('terminal result disagrees with sample quality');
  }
  if (observedDecision) {
    const expected = observedDecision.role === 'held' ? prior : outcomes[observedDecision.role];
    if (expected !== undefined &&
        (expected !== observedDecision.value || (end !== undefined && end !== observedDecision.value))) {
      issues.push('decision, retained state and terminal result disagree');
    }
    if (observedDecision.role === 'held' && observedDecision.value !== 0 && observedDecision.value !== 1) {
      issues.push('held decision has an invalid alarm state');
    }
  }
  if (issues.length > 0) {
    return { ...common, status: 'inconsistent', issues };
  }

  const path = candidates.find(candidate => candidate.length === events.length);
  if (!path || !byRole.has('begin') || !byRole.has('end')) {
    return { ...common, status: 'partial', issues: ['invocation boundaries or required probes are missing'] };
  }

  return {
    ...common,
    status: 'complete',
    issues: [],
    prior,
    level: byRole.get('level')?.value ?? null,
    decision: observedDecision.role,
    result: end,
    retainedState: observedDecision.role === 'rejected' ? prior : end,
    durationTicks: String(events.at(-1).tick - events[0].tick),
  };
}

function compatiblePath(path, events) {
  let previousIndex = -1;
  let previousSequence;
  for (const event of events) {
    const index = path.indexOf(event.role, previousIndex + 1);
    if (index === -1) {
      return false;
    }
    // Events of a single invocation occupy consecutive sequence numbers in this ABI.
    if (previousSequence !== undefined && index - previousIndex !== event.sequence - previousSequence) {
      return false;
    }
    previousIndex = index;
    previousSequence = event.sequence;
  }
  return true;
}

export function findMissingRanges(events, endSequence) {
  const gaps = [];
  let expected = 1;
  for (const event of events) {
    if (event.sequence > expected) {
      gaps.push({ from: expected, to: event.sequence - 1 });
    }
    expected = event.sequence + 1;
  }
  if (endSequence !== null && expected <= endSequence) {
    gaps.push({ from: expected, to: endSequence });
  }
  return gaps;
}

function checkStateLink(row, previous, reanchored) {
  if (row.status !== 'complete') {
    return 'unknown';
  }
  if (previous === undefined || reanchored) {
    return 'observed';
  }
  if (row.prior === previous) {
    return 'matched';
  }
  row.status = 'inconsistent';
  row.issues.push('incoming alarm state disagrees with the preceding established state');
  delete row.decision;
  delete row.result;
  delete row.retainedState;
  delete row.durationTicks;
  // Latency qualification depends on clock evidence, not the alarm state chain, so it stays.
  return 'contradiction';
}

export function reconstruct(snapshot) {
  const { capture, artifact, events } = snapshot;
  const bench = snapshot.bench ?? [];
  const lookup = new Map(artifact.sites.map(site => [site.offset, site]));
  const groups = capture.plan.samples.map(() => []);
  for (const event of events) {
    const site = lookup.get(event.offset);
    groups[event.cycle].push({ ...event, role: site?.role, functionIndex: site?.functionIndex });
  }
  const gaps = findMissingRanges(events, capture.lastSequence);
  const hasBench = bench.length > 0;
  const hasTiming = capture.plan.timing !== undefined &&
    (capture.plan.timing.limit !== null || capture.plan.samples.some(sample => sample.limit !== null));
  const model = hasBench ? buildClockModel(bench, capture.plan) : null;
  const resets = model?.resets ?? [];
  const resetCycles = new Set(resets.map(reset => reset.cycle));  let previous = capture.plan.initial;
  const samples = capture.plan.samples.map(sample => {
    const row = { key: sample.key, cycle: sample.cycle, ...classify(groups[sample.cycle], sample) };
    // A thermal reset restarts the board's held state, so the chain re-anchors on the next cycle.
    const reanchored = sample.cycle > 0 && resetCycles.has(sample.cycle - 1);
    row.stateLink = checkStateLink(row, previous, reanchored);
    previous = row.status === 'complete' ? row.retainedState : undefined;
    if (hasTiming) {
      const endEvent = groups[sample.cycle].find(event => event.role === 'end') ?? groups[sample.cycle].at(-1);
      row.latency = qualifyLatency(model, sample.cycle, endEvent?.tick, sample.limit);
      row.clockSegment = segmentForCycle(sample.cycle, resets);
    }
    return row;
  });
  const counts = { complete: 0, partial: 0, missing: 0, inconsistent: 0 };
  for (const row of samples) {
    counts[row.status]++;
  }
  const latencyCounts = hasTiming
    ? samples.reduce((tally, row) => {
      tally[row.latency.status]++;
      return tally;
    }, { within: 0, exceeded: 0, indeterminate: 0 })
    : null;
  return {
    captureId: capture.id,
    build: artifact.digest,
    trial: capture.plan.trial,
    status: capture.status,
    lastSequence: capture.lastSequence,
    overall: gaps.length === 0 && counts.complete === samples.length ? 'complete' : 'limited',
    timing: hasTiming ? {
      driftPpm: capture.plan.timing.driftPpm,
      resets: resets.map((reset, index) => ({ ...reset, benchTime: String(reset.benchTime), segment: index + 1 })),
      beaconCount: bench.filter(entry => entry.kind === 'beacon').length,
      stimulusCount: bench.filter(entry => entry.kind === 'stimulus').length,
      latencyCounts,
    } : null,
    gaps,
    counts,
    samples,
  };
}
