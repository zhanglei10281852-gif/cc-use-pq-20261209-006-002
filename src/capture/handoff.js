import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reconstruct } from '../analysis/reconstruct.js';
import { LIMITS, buildKey, enforce } from '../contracts.js';
import { readBounded } from '../files.js';
import { auditProjection, descriptorBytes, descriptorDigest, parseDescriptor, replayRawEvidence } from './audit.js';
import { maxBenchPacketBytes } from './bench.js';
import { maxPageBytes } from './page.js';

const manifestName = 'evidence.json';
const artifactName = 'artifact.wasm';

function filename(number) {
  return 'page-' + String(number).padStart(4, '0') + '.spg';
}

function benchFilename(number) {
  return 'bench-' + String(number).padStart(4, '0') + '.sbn';
}

function receipt(replayed, manifestDigest) {
  return {
    manifestDigest,
    captureId: replayed.capture.id,
    build: replayed.capture.digest,
    pages: replayed.pages,
    benchPackets: replayed.benchPackets,
    records: replayed.events.length,
    benchEntries: replayed.bench.length,
    repeatedRecords: replayed.duplicates,
    gaps: replayed.gaps,
    coverage: reconstruct(replayed).overall,
  };
}

export function writeHandoff(ledger, id, folder) {
  return ledger.readOriginals(id, ({ descriptor, binary, rawPage, rawBenchPacket, indexed, bench }) => {
    enforce(descriptor.lastSequence !== null, 'handoff requires sealed evidence');
    const replayed = replayRawEvidence(descriptor, binary, rawPage, rawBenchPacket);
    // Complete auditing before creating the destination. The manifest is written last.
    auditProjection(replayed, indexed, bench);
    const bytes = descriptorBytes(descriptor);
    mkdirSync(folder);
    const write = (path, contents) => writeFileSync(join(folder, path), contents, { flag: 'wx' });
    write(artifactName, binary);
    for (const entry of descriptor.pages) {
      write(filename(entry.number), rawPage(entry.number));
    }
    for (const entry of descriptor.benchPackets) {
      write(benchFilename(entry.number), rawBenchPacket(entry.number));
    }
    write(manifestName, bytes);
    return receipt(replayed, descriptorDigest(bytes));
  });
}

export function verifyHandoff(folder, manifestDigest) {
  const expected = buildKey(manifestDigest);
  const bytes = readBounded(join(folder, manifestName), LIMITS.jsonBytes);
  enforce(descriptorDigest(bytes) === expected, 'evidence manifest digest mismatch');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const input = parseDescriptor(JSON.parse(decoder.decode(bytes)));
  enforce(input.schema === 'strain-evidence-2', 'evidence handoff uses an unsupported descriptor schema');
  enforce(input.lastSequence !== null, 'evidence handoff is not sealed');
  const expectedNames = new Set([
    artifactName,
    manifestName,
    ...input.pages.map(entry => filename(entry.number)),
    ...input.benchPackets.map(entry => benchFilename(entry.number)),
  ]);
  const entries = readdirSync(folder, { withFileTypes: true });
  enforce(entries.length === expectedNames.size &&
    entries.every(entry => entry.isFile() && expectedNames.has(entry.name)),
  'evidence directory differs from its manifest');
  const binary = readBounded(join(folder, artifactName), LIMITS.binaryBytes);
  const replayed = replayRawEvidence(
    input,
    binary,
    number => readBounded(join(folder, filename(number)), maxPageBytes),
    number => readBounded(join(folder, benchFilename(number)), maxBenchPacketBytes));
  return { ...receipt(replayed, expected), report: reconstruct(replayed) };
}
