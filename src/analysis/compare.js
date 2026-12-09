import { enforce } from '../contracts.js';
import { reconstruct } from './reconstruct.js';

function roleFingerprint(sample) {
  return sample.observed.map(event => event.role).join('/');
}

function probeDifference(reference, candidate) {
  const left = reference.observed;
  const right = candidate.observed;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const a = left[index] ?? null;
    const b = right[index] ?? null;
    if (a?.role !== b?.role || a?.value !== b?.value) {
      return { reference: a, candidate: b };
    }
  }
  return null;
}

function identify(plans) {
  const [old, current] = plans;
  enforce(old.trial === current.trial && old.initial === current.initial,
    'captures do not share the same trial and initial alarm state');
  enforce(old.samples.length === current.samples.length, 'trial plans cover different sample counts');
  for (const [index, sample] of old.samples.entries()) {
    const other = current.samples[index];
    enforce(sample.key === other.key && sample.raw === other.raw && sample.valid === other.valid,
      'trial plans disagree at sample ' + sample.key);
  }
}

export function compareSnapshots(referenceSnapshot, candidateSnapshot) {
  identify([referenceSnapshot.capture.plan, candidateSnapshot.capture.plan]);
  const reference = reconstruct(referenceSnapshot);
  const candidate = reconstruct(candidateSnapshot);
  const diffs = [];
  const unavailable = [];
  let firstControlChange = null;
  let firstProbeChange = null;
  let firstResultChange = null;
  let prefixComplete = true;
  let matched = 0;

  for (const old of reference.samples) {
    const current = candidate.samples[old.cycle];
    if (old.status !== 'complete' || current.status !== 'complete') {
      unavailable.push({ key: old.key, reference: old.status, candidate: current.status });
      prefixComplete = false;
      continue;
    }
    const change = probeDifference(old, current);
    if (!change) {
      matched++;
      continue;
    }
    const item = {
      key: old.key,
      cycle: old.cycle,
      verifiedPrefix: prefixComplete && !reference.gaps.some(gap => gap.from < old.firstSequence) &&
        !candidate.gaps.some(gap => gap.from < current.firstSequence),
      firstDifferentProbe: change,
      referenceDecision: old.decision,
      candidateDecision: current.decision,
      referenceResult: old.result,
      candidateResult: current.result,
      controlChanged: roleFingerprint(old) !== roleFingerprint(current),
    };
    diffs.push(item);
    firstProbeChange ??= item.key;
    if (item.controlChanged) {
      firstControlChange ??= item.key;
    }
    if (old.result !== current.result) {
      firstResultChange ??= item.key;
    }
  }

  return {
    trial: reference.trial,
    reference: { captureId: reference.captureId, build: reference.build, coverage: reference.overall, gaps: reference.gaps },
    candidate: { captureId: candidate.captureId, build: candidate.build, coverage: candidate.overall, gaps: candidate.gaps },
    summary: {
      matched,
      changed: diffs.length,
      unavailable: unavailable.length,
      firstProbeChange,
      firstControlChange,
      firstResultChange,
      completeComparison: reference.overall === 'complete' && candidate.overall === 'complete',
    },
    diffs,
    unavailable,
  };
}
