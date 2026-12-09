import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconstruct } from '../analysis/reconstruct.js';
import { decodePage } from '../capture/page.js';
import { EvidenceLedger } from '../capture/ledger.js';
import { enforce, parsePlan, sha256 } from '../contracts.js';
import { captureTrial } from './capture.js';
import { buildBenchEvidence } from './bench.js';
import { writeHandoff, verifyHandoff } from '../capture/handoff.js';

// One real firmware trial that experiences a thermal reset mid-run. The bench keeps taking evidence
// while the review is being signed, and a post-reset page arrives after the first review starts but
// before its result is returned.
export function jointAcceptancePlan() {
  return parsePlan({
    trial: 'joint-reset-acceptance',
    initial: 0,
    timing: { limit: '20000', driftPpm: 0 },
    samples: [
      { key: 'baseline', raw: 5, valid: 1 },
      { key: 'rise', raw: 25, valid: 1 },
      { key: 'after-reset-hold', raw: 17, valid: 1 },
      { key: 'after-reset-release', raw: 9, valid: 1 },
      { key: 'disconnected', raw: 30, valid: 0 },
      { key: 're-arm', raw: 22, valid: 1 },
    ],
  });
}

export function runJointTrial(plan = jointAcceptancePlan()) {
  let tick = 10000n;
  let lastCycle = -1;
  return captureTrial('candidate', plan, {
    pageSize: 3,
    resets: [{ afterCycle: 1 }],
    clock: cycle => {
      if (cycle !== lastCycle) {
        lastCycle = cycle;
        if (cycle === 2) {
          tick = 0n;
        }
      }
      return tick += 10n;
    },
  });
}

// Runs the full joint acceptance against a file-backed archive so evidence keeps arriving while a
// review is open. Returns a JSON-safe result object.
export function runJointAcceptance() {
  const directory = mkdtempSync(join(tmpdir(), 'strain-joint-'));
  try {
    const archive = join(directory, 'evidence.sqlite');
    const plan = jointAcceptancePlan();
    const trial = runJointTrial(plan);
    const bench = buildBenchEvidence(trial, { beaconError: 7n, driftPpm: 0 });
    const resetPageIndex = trial.pages.findIndex(page => decodePage(page).records[0].cycle === 2);
    enforce(resetPageIndex > 0, 'joint trial must place the reset on a page boundary');

    const ledger = new EvidenceLedger(archive, { writable: true });
    ledger.register(trial.binary);
    ledger.declare(trial.captureId, trial.digest, trial.plan);

    // Bench markers and the pre-reset probe pages are the evidence available when review one starts.
    const preResetPages = trial.pages.slice(0, resetPageIndex);
    for (const packet of bench.packets) {
      ledger.ingestBench(packet);
    }
    for (const page of preResetPages.toReversed()) {
      ledger.ingest(page);
    }

    // First review begins on the evidence-complete prefix.
    const firstOpen = ledger.beginReview(trial.captureId);
    enforce(firstOpen.report.overall === 'limited', 'first review must be limited before the late page arrives');
    const firstReview = ledger.recordReview(trial.captureId, firstOpen.basisDigest,
      firstOpen.report, bench.entries.at(-1).benchTime);

    // The post-reset page reaches the bench after review one started but before this run returns.
    const latePage = trial.pages[resetPageIndex];
    const latePageBytes = Buffer.from(latePage);
    const latePageHash = sha256(latePageBytes);
    const lateReceipt = ledger.ingest(latePage);
    enforce(lateReceipt.status === 'accepted' && lateReceipt.sha === latePageHash,
      'the late post-reset page was not archived under its original bytes');

    // Review one remains pinned to the packets it actually used.
    const storedFirst = ledger.review(trial.captureId, firstReview.reviewNo);
    enforce(storedFirst.basisDigest === firstReview.basisDigest &&
      storedFirst.basis.packets.length === preResetPages.length + bench.packets.length,
      'the first review changed after later evidence arrived');

    // Remaining pages arrive and the capture is sealed; the second review reaches a full verdict.
    for (const page of trial.pages.slice(resetPageIndex + 1).toReversed()) {
      ledger.ingest(page);
    }
    ledger.seal(trial.captureId, trial.lastSequence);
    const finalOpen = ledger.beginReview(trial.captureId);
    const finalReview = ledger.recordReview(trial.captureId, finalOpen.basisDigest,
      finalOpen.report, bench.entries.at(-1).benchTime + 1000n);
    enforce(finalOpen.basisDigest !== firstReview.basisDigest, 'the new review must cite the enlarged basis');
    const report = reconstruct(ledger.snapshot(trial.captureId));

    // Alarm location across the reset: the held branch after reset anchors on the initial state.
    const afterReset = report.samples[2];
    enforce(afterReset.clockSegment === 1 && afterReset.stateLink === 'observed',
      'the post-reset alarm location must re-anchor on the new clock segment');
    enforce(afterReset.decision === 'held', 'the deadband reading after reset must take the held branch');

    // Every latency verdict comes from an interval whose width is explained by the beacon errors.
    for (const sample of report.samples) {
      enforce(sample.latency.status === 'within', 'sample ' + sample.key + ' missed its timing verdict');
      const span = BigInt(sample.latency.interval.high) - BigInt(sample.latency.interval.low);
      enforce(span <= 14n, 'latency interval is wider than the bench beacon error can explain');
    }

    const audit = ledger.audit(trial.captureId);
    enforce(audit.records === trial.lastSequence && audit.benchEntries === bench.entries.length,
      'raw audit does not account for every probe and bench record');

    // The late page is independently retrievable byte-for-byte after the fact.
    const exported = ledger.rawPage(trial.captureId, lateReceipt.pageNo);
    enforce(exported.equals(latePageBytes) && sha256(exported) === latePageHash,
      'the late page cannot be replayed from its archived raw bytes');

    // Handoff packages probe pages and bench packets; verification reconstructs the same verdicts.
    const bundle = join(directory, 'handoff');
    const handoffReceipt = writeHandoff(ledger, trial.captureId, bundle);
    const verified = verifyHandoff(bundle, handoffReceipt.manifestDigest);
    enforce(verified.coverage === 'complete' && verified.benchPackets === bench.packets.length,
      'independent handoff verification lost bench evidence');
    enforce(verified.report.samples.every(sample => sample.latency.status === 'within'),
      'independent verification reproduced different latency verdicts');

    const reviews = ledger.listReviews(trial.captureId);
    ledger.close();

    const result = {
      directory,
      captureId: trial.captureId,
      pages: trial.pages.length,
      resetPageNo: lateReceipt.pageNo,
      latePageHash,
      firstReview: { reviewNo: firstReview.reviewNo, basisDigest: firstReview.basisDigest },
      finalReview: { reviewNo: finalReview.reviewNo, basisDigest: finalReview.basisDigest },
      reviewCount: reviews.length,
      timing: report.timing,
      latencyCounts: report.timing.latencyCounts,
      alarmAfterReset: { key: afterReset.key, decision: afterReset.decision, stateLink: afterReset.stateLink },
      audit,
      handoff: handoffReceipt,
      verifiedCoverage: verified.coverage,
    };
    rmSync(directory, { recursive: true, force: true });
    return result;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
