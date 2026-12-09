#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { compareSnapshots } from '../src/analysis/compare.js';
import { reconstruct } from '../src/analysis/reconstruct.js';
import { inspectWasm } from '../src/artifact/catalog.js';
import { verifyHandoff, writeHandoff } from '../src/capture/handoff.js';
import { EvidenceLedger } from '../src/capture/ledger.js';
import { maxBenchPacketBytes } from '../src/capture/bench.js';
import { maxPageBytes } from '../src/capture/page.js';
import { LIMITS, enforce } from '../src/contracts.js';
import { captureTrial } from '../src/lab/capture.js';
import { runDemo } from '../src/lab/demo.js';
import { runJointAcceptance } from '../src/lab/joint-acceptance.js';
import { stressTrial } from '../src/lab/evaluate-stress.js';
import { readBounded, readJson } from '../src/files.js';
import { writeBundle } from '../src/lab/files.js';

function withLedger(path, writable, use) {
  const ledger = new EvidenceLedger(path, { writable });
  try {
    return use(ledger);
  } finally {
    ledger.close();
  }
}

function asNumber(value) {
  enforce(typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value), 'expected a decimal integer');
  return Number(value);
}

const commands = {
  inspect: {
    args: 'WASM',
    run: binary => inspectWasm(readBounded(binary, LIMITS.binaryBytes)),
  },
  record: {
    args: 'SPECIMEN PLAN OUTPUT PAGE_SIZE',
    run: (specimen, plan, output, size) =>
      writeBundle(output, captureTrial(specimen, readJson(plan), { pageSize: asNumber(size) })),
  },
  declare: {
    args: 'ARCHIVE CAPTURE_ID WASM PLAN',
    run: (db, id, binary, planPath) => {
      const bytes = readBounded(binary, LIMITS.binaryBytes);
      const plan = readJson(planPath);
      return withLedger(db, true, ledger => ledger.declare(id, ledger.register(bytes).digest, plan));
    },
  },
  ingest: {
    args: 'ARCHIVE PAGE',
    run: (db, path) => withLedger(db, true, ledger => ledger.ingest(readBounded(path, maxPageBytes))),
  },
  bench: {
    args: 'ARCHIVE BENCH_PACKET',
    run: (db, path) => withLedger(db, true, ledger =>
      ledger.ingestBench(readBounded(path, maxBenchPacketBytes))),
  },
  'bench-evidence': {
    args: 'ARCHIVE CAPTURE_ID BENCH_ENTRY_SEQUENCE',
    run: (db, id, sequence) => withLedger(db, false, ledger =>
      ledger.benchEvidence(id, asNumber(sequence))),
  },
  packet: {
    args: 'ARCHIVE CAPTURE_ID BENCH_PACKET_NUMBER OUTPUT',
    run: (db, id, packetNo, output) => withLedger(db, false, ledger => {
      const bytes = ledger.rawBenchPacket(id, asNumber(packetNo));
      writeFileSync(output, bytes, { flag: 'wx' });
      return { bytes: bytes.length, output };
    }),
  },
  review: {
    args: 'ARCHIVE CAPTURE_ID [BENCH_TIME]',
    run: (db, id, benchTime) => withLedger(db, true, ledger => {
      const opened = ledger.beginReview(id);
      const verdict = {
        generatedAt: new Date().toISOString(),
        overall: opened.report.overall,
        counts: opened.report.counts,
        gaps: opened.report.gaps,
        timing: opened.report.timing,
        samples: opened.report.samples.map(sample => ({
          key: sample.key,
          cycle: sample.cycle,
          status: sample.status,
          stateLink: sample.stateLink,
          decision: sample.decision ?? null,
          result: sample.result ?? null,
          latency: sample.latency ?? null,
        })),
      };
      return ledger.recordReview(id, opened.basisDigest, verdict, benchTime);
    }),
  },
  reviews: {
    args: 'ARCHIVE CAPTURE_ID',
    run: (db, id) => withLedger(db, false, ledger => ledger.listReviews(id)),
  },
  seal: {
    args: 'ARCHIVE CAPTURE_ID LAST_SEQUENCE',
    run: (db, id, last) => withLedger(db, true, ledger => ledger.seal(id, asNumber(last))),
  },
  report: {
    args: 'ARCHIVE CAPTURE_ID',
    run: (db, id) => withLedger(db, false, ledger => reconstruct(ledger.snapshot(id))),
  },
  compare: {
    args: 'ARCHIVE REFERENCE_ID CANDIDATE_ID',
    run: (db, reference, candidate) =>
      withLedger(db, false, ledger => compareSnapshots(...ledger.snapshots([reference, candidate]))),
  },
  evidence: {
    args: 'ARCHIVE CAPTURE_ID SEQUENCE',
    run: (db, id, sequence) => withLedger(db, false, ledger => ledger.evidence(id, asNumber(sequence))),
  },
  page: {
    args: 'ARCHIVE CAPTURE_ID PAGE_NUMBER OUTPUT',
    run: (db, id, pageNo, output) => withLedger(db, false, ledger => {
      const bytes = ledger.rawPage(id, asNumber(pageNo));
      writeFileSync(output, bytes, { flag: 'wx' });
      return { bytes: bytes.length, output };
    }),
  },
  audit: {
    args: 'ARCHIVE CAPTURE_ID',
    run: (db, id) => withLedger(db, false, ledger => ledger.audit(id)),
  },
  handoff: {
    args: 'ARCHIVE CAPTURE_ID OUTPUT',
    run: (db, id, folder) => withLedger(db, false, ledger => writeHandoff(ledger, id, folder)),
  },
  verify: {
    args: 'FOLDER MANIFEST_SHA256',
    run: verifyHandoff,
  },
  stress: {
    args: 'SAMPLE_COUNT',
    run: size => stressTrial(asNumber(size)),
  },
  'joint-acceptance': {
    args: '',
    run: () => runJointAcceptance(),
  },
  demo: {
    args: '',
    run: runDemo,
  },
};

function usage() {
  const lines = Object.entries(commands).map(([name, { args }]) => ('  ' + name + ' ' + args).trimEnd());
  return ['Usage: node bin/strain-probe.js COMMAND [arguments]', ...lines].join('\n');
}

function print(value) {
  console.log(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? String(item) : item, 2));
}

const [command, ...args] = process.argv.slice(2);
if (command === '--help' || (command === undefined && args.length === 0)) {
  console.log(usage());
} else {
  try {
    enforce(Object.hasOwn(commands, command), 'unknown command ' + command);
    const entry = commands[command];
    const length = entry.args ? entry.args.split(' ').filter(token => !token.startsWith('[')).length : 0;
    const maximum = entry.args ? entry.args.split(' ').length : 0;
    enforce(args.length >= length && args.length <= maximum, 'expected ' + command + ' ' + entry.args);
    print(entry.run(...args));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
