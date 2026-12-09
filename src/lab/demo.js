import { compareSnapshots } from '../analysis/compare.js';
import { reconstruct } from '../analysis/reconstruct.js';
import { EvidenceLedger } from '../capture/ledger.js';
import { decodePage } from '../capture/page.js';
import { enforce } from '../contracts.js';
import { captureTrial } from './capture.js';
import { laboratoryPlan } from './specimens.js';

function archive(ledger, captured, acceptPage) {
  ledger.register(captured.binary);
  ledger.declare(captured.captureId, captured.digest, captured.plan);
  const pages = captured.pages.filter(acceptPage);
  for (const page of pages.toReversed()) {
    ledger.ingest(page);
  }
  const retry = ledger.ingest(pages[0]);
  enforce(retry.status === 'duplicate', 'duplicate transport page unexpectedly changed the archive');
  ledger.seal(captured.captureId, captured.lastSequence);
}

export function runDemo() {
  const plan = laboratoryPlan();
  const reference = captureTrial('reference', plan, { pageSize: 6 });
  const candidate = captureTrial('candidate', plan, { pageSize: 6 });
  const cut = captureTrial('candidate', plan, { pageSize: 6 });
  const omittedPage = cut.pages.find(page => decodePage(page).records.some(record => plan.samples[record.cycle].key === 'fall'));
  const ledger = new EvidenceLedger(':memory:', { writable: true });

  try {
    archive(ledger, reference, () => true);
    archive(ledger, candidate, () => true);
    archive(ledger, cut, page => page !== omittedPage);

    const [referenceEvidence, candidateEvidence, cutEvidence] = ledger.snapshots([
      reference.captureId, candidate.captureId, cut.captureId,
    ]);
    const comparison = compareSnapshots(referenceEvidence, candidateEvidence);
    const limitedComparison = compareSnapshots(referenceEvidence, cutEvidence);
    const complete = reconstruct(candidateEvidence);
    const limited = reconstruct(cutEvidence);
    const divergence = comparison.diffs.find(item => item.key === comparison.summary.firstControlChange);
    const firstWitness = divergence.firstDifferentProbe.candidate.sequence;

    enforce(comparison.summary.completeComparison && comparison.summary.firstControlChange === 'fall',
      'the complete run did not establish the first changed branch');
    enforce(comparison.summary.firstResultChange === 'ramp',
      'the complete run did not establish the changed alarm result');
    enforce(limited.overall === 'limited' && limited.gaps.length === 1 &&
      limitedComparison.unavailable.some(sample => sample.key === 'fall'),
    'missing evidence did not limit the attribution');
    return {
      trial: plan.trial,
      complete,
      comparison,
      limitedComparison,
      limited,
      proof: ledger.evidence(candidate.captureId, firstWitness),
    };
  } finally {
    ledger.close();
  }
}
