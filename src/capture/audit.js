import { inspectWasm } from '../artifact/catalog.js';
import { validateProbeOrdering } from '../analysis/timing.js';
import { LIMITS, buildKey, captureKey, enforce, parsePlan, safeInteger, sha256 } from '../contracts.js';
import { findMissingRanges } from '../analysis/reconstruct.js';
import { decodeBenchPacket } from './bench.js';
import { decodePage } from './page.js';

function duplicateMatches(old, event) {
  return old.cycle === event.cycle && old.offset === event.offset &&
    old.value === event.value && old.tick === event.tick;
}

function parsePacketDescriptors(pages, end) {
  enforce(Array.isArray(pages) && pages.length <= LIMITS.capturePages, 'invalid evidence page list');
  let previous = 0;
  return pages.map(page => {
    enforce(page && typeof page === 'object', 'invalid evidence page descriptor');
    const number = safeInteger(page.number, 1, LIMITS.capturePages, 'page number');
    const first = safeInteger(page.first, 1, LIMITS.captureRecords, 'first page sequence');
    const last = safeInteger(page.last, first, LIMITS.captureRecords, 'last page sequence');
    enforce(end === null || last <= end, 'page exceeds archived ending sequence');
    enforce(last - first < LIMITS.pageRecords, 'declared page range is oversized');
    enforce(number > previous, 'page descriptors are repeated or out of order');
    previous = number;
    return { number, digest: buildKey(page.digest), first, last };
  });
}

function parseBenchDescriptors(packets) {
  const list = packets ?? [];
  enforce(Array.isArray(list) && list.length <= LIMITS.benchPackets, 'invalid bench packet list');
  let previous = 0;
  return list.map(packet => {
    enforce(packet && typeof packet === 'object', 'invalid bench packet descriptor');
    const number = safeInteger(packet.number, 1, LIMITS.benchPackets, 'bench packet number');
    const first = safeInteger(packet.first, 1, LIMITS.benchEntries, 'first bench entry sequence');
    const last = safeInteger(packet.last, first, LIMITS.benchEntries, 'last bench entry sequence');
    enforce(last - first < LIMITS.benchPacketRecords, 'declared bench packet range is oversized');
    enforce(number > previous, 'bench descriptors are repeated or out of order');
    previous = number;
    return { number, digest: buildKey(packet.digest), first, last };
  });
}

export function parseDescriptor(descriptor) {
  enforce(descriptor?.schema === 'strain-evidence-1' || descriptor?.schema === 'strain-evidence-2',
    'unknown evidence descriptor');
  const captureId = captureKey(descriptor.captureId);
  const build = buildKey(descriptor.build);
  const lastSequence = descriptor.lastSequence === null
    ? null : safeInteger(descriptor.lastSequence, 0, LIMITS.captureRecords, 'last sequence');
  return {
    schema: descriptor.schema,
    captureId,
    build,
    plan: parsePlan(descriptor.plan),
    lastSequence,
    pages: parsePacketDescriptors(descriptor.pages, lastSequence),
    benchPackets: parseBenchDescriptors(descriptor.benchPackets),
  };
}

function readPage(rawPage, descriptor, entry, sites) {
  const page = decodePage(rawPage(entry.number));
  enforce(page.captureId === descriptor.captureId && page.digest === descriptor.build,
    'raw page has a different capture or build');
  enforce(page.pageNo === entry.number && page.sha === entry.digest,
    'raw page number or digest does not match its descriptor');
  enforce(page.records[0].sequence === entry.first && page.records.at(-1).sequence === entry.last,
    'raw page sequence bounds do not match its descriptor');

  for (const record of page.records) {
    enforce(record.cycle < descriptor.plan.samples.length && sites.has(record.offset),
      'raw probe is outside the declared trial or build');
  }
  return page;
}

export function replayRawEvidence(input, binary, rawPage, rawBenchPacket) {
  const descriptor = parseDescriptor(input);
  const artifact = inspectWasm(binary);
  enforce(artifact.digest === descriptor.build, 'Wasm bytes do not match the descriptor build');
  const sites = new Set(artifact.sites.map(site => site.offset));
  const bySequence = new Map();
  let duplicates = 0;

  for (const entry of descriptor.pages) {
    const page = readPage(rawPage, descriptor, entry, sites);
    for (const record of page.records) {
      const previous = bySequence.get(record.sequence);
      if (previous) {
        enforce(duplicateMatches(previous, record), 'raw pages disagree at sequence ' + record.sequence);
        previous.sources.push(entry.number);
        duplicates++;
      } else {
        bySequence.set(record.sequence, { ...record, pageNo: entry.number, sources: [entry.number] });
      }
    }
  }

  const bench = replayBench(descriptor, rawBenchPacket);
  const resets = bench.filter(entry => entry.kind === 'reset')
    .sort((a, b) => (a.benchTime === b.benchTime ? 0 : a.benchTime < b.benchTime ? -1 : 1));

  const events = Array.from(bySequence.values()).sort((a, b) => a.sequence - b.sequence);
  validateProbeOrdering(events, resets);

  const capture = {
    id: descriptor.captureId,
    digest: descriptor.build,
    plan: descriptor.plan,
    lastSequence: descriptor.lastSequence,
    status: descriptor.lastSequence === null ? 'open' : 'sealed',
  };
  return {
    capture,
    artifact,
    events,
    bench,
    duplicates,
    pages: descriptor.pages.length,
    benchPackets: descriptor.benchPackets.length,
    gaps: findMissingRanges(events, descriptor.lastSequence),
  };
}

function replayBench(descriptor, rawBenchPacket) {
  const bench = [];
  if (descriptor.schema === 'strain-evidence-1') {
    enforce(descriptor.benchPackets.length === 0, 'legacy descriptor cannot reference bench packets');
    return bench;
  }
  enforce(typeof rawBenchPacket === 'function', 'bench packet reader is required for this evidence descriptor');
  const bySequence = new Map();
  for (const entry of descriptor.benchPackets) {
    const packet = decodeBenchPacket(rawBenchPacket(entry.number));
    enforce(packet.captureId === descriptor.captureId && packet.digest === descriptor.build,
      'raw bench packet has a different capture or build');
    enforce(packet.packetNo === entry.number && packet.sha === entry.digest,
      'raw bench packet number or digest does not match its descriptor');
    enforce(packet.entries[0].sequence === entry.first && packet.entries.at(-1).sequence === entry.last,
      'raw bench packet sequence bounds do not match its descriptor');
    for (const record of packet.entries) {
      const previous = bySequence.get(record.sequence);
      if (previous) {
        enforce(previous.kind === record.kind && previous.benchTime === record.benchTime &&
          previous.cycle === (record.cycle ?? null) &&
          (previous.tick === undefined ? record.tick === undefined : previous.tick === record.tick) &&
          (previous.error === undefined ? record.error === undefined : previous.error === record.error),
          'raw bench packets disagree at entry sequence ' + record.sequence);
        previous.sources.push(entry.number);
      } else {
        bySequence.set(record.sequence, { ...record, sources: [entry.number] });
      }
    }
  }
  bench.push(...Array.from(bySequence.values()).sort((a, b) => a.sequence - b.sequence));
  return bench;
}

export function auditProjection(replayed, indexed, benchIndexed) {
  enforce(replayed.events.length === indexed.length, 'archive index has a different probe count');
  for (const [index, event] of replayed.events.entries()) {
    const stored = indexed[index];
    enforce(stored.sequence === event.sequence && duplicateMatches(stored, event),
      'archive index disagrees with raw evidence at sequence ' + event.sequence);
    enforce(event.sources.includes(stored.pageNo), 'archive index points to the wrong source page at ' + event.sequence);
  }
  if (benchIndexed !== undefined) {
    enforce(replayed.bench.length === benchIndexed.length,
      'archive index has a different bench entry count');
    for (const [index, entry] of replayed.bench.entries()) {
      const stored = benchIndexed[index];
      enforce(stored.sequence === entry.sequence && stored.kind === entry.kind &&
        BigInt(stored.benchTime) === entry.benchTime,
        'archive index disagrees with raw bench evidence at entry sequence ' + entry.sequence);
    }
  }
  return {
    captureId: replayed.capture.id,
    status: replayed.capture.status,
    build: replayed.capture.digest,
    pages: replayed.pages,
    benchPackets: replayed.benchPackets,
    benchEntries: replayed.bench.length,
    records: indexed.length,
    repeatedRecords: replayed.duplicates,
    gaps: replayed.gaps,
  };
}

export function descriptorBytes(descriptor) {
  return Buffer.from(JSON.stringify(parseDescriptor(descriptor), null, 2) + '\n');
}

export function descriptorDigest(bytes) {
  return sha256(bytes);
}
