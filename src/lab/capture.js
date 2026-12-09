import { randomBytes } from 'node:crypto';
import { inspectWasm } from '../artifact/catalog.js';
import { encodePage } from '../capture/page.js';
import { LIMITS, captureKey, enforce, parsePlan, safeInteger } from '../contracts.js';
import { specimen } from './specimens.js';

export function captureTrial(specimenName, planInput, options = {}) {
  const plan = parsePlan(planInput);
  const captureId = captureKey(options.captureId ?? randomBytes(16).toString('hex'));
  const pageSize = safeInteger(options.pageSize ?? 64, 1, LIMITS.pageRecords, 'page size');
  const clock = options.clock ?? process.hrtime.bigint;
  const resets = options.resets ?? [];
  for (const reset of resets) {
    safeInteger(reset.afterCycle, 0, plan.samples.length - 2, 'reset cycle');
  }
  const resetAfter = new Set(resets.map(reset => reset.afterCycle));
  const binary = specimen(specimenName);
  const artifact = inspectWasm(binary);
  const byLabel = new Map(artifact.sites.map(site => [site.label, site]));
  const pages = [];
  let records = [];
  let cycle = -1;
  let sequence = 0;
  let state = plan.initial;
  let lastTick = 0n;
  const sampleResults = [];

  function flush() {
    enforce(pages.length < LIMITS.capturePages, 'capture exceeds page limit');
    const pageNo = pages.length + 1;
    pages.push(encodePage({ captureId, digest: artifact.digest, pageNo, records }));
    records = [];
  }

  function probe(value, label) {
    const site = byLabel.get(label);
    enforce(site && cycle >= 0, 'laboratory probe did not match the executing specimen');
    enforce(sequence < LIMITS.captureRecords, 'capture exceeds record limit');
    const tick = clock(cycle);
    enforce(typeof tick === 'bigint' && tick >= lastTick,
      'laboratory clock is not monotonic within its clock segment');
    lastTick = tick;
    records.push({ sequence: ++sequence, cycle, offset: site.offset, value, tick });
    if (records.length === pageSize) {
      flush();
    }
  }

  // Only the two built-in specimens are instantiated. Archive registration is an offline operation.
  let instance = new WebAssembly.Instance(new WebAssembly.Module(binary), { strain: { probe } });
  for (const sample of plan.samples) {
    cycle = sample.cycle;
    const result = instance.exports.evaluate(sample.raw, sample.valid, state);
    enforce(result === -1 || result === 0 || result === 1, 'invalid result from laboratory specimen');
    if (result >= 0) {
      state = result;
    }
    sampleResults.push({ key: sample.key, result, retainedState: state });
    if (resetAfter.has(cycle)) {
      // A thermal reset restarts the board clock from a low scale and drops volatile state.
      if (records.length > 0) {
        flush();
      }
      lastTick = 0n;
      state = plan.initial;
      instance = new WebAssembly.Instance(new WebAssembly.Module(binary), { strain: { probe } });
    }
  }
  if (records.length > 0) {
    flush();
  }

  return {
    captureId,
    digest: artifact.digest,
    binary,
    plan,
    lastSequence: sequence,
    pages,
    sampleResults,
    resets: resets.map(reset => ({ ...reset })),
  };
}
