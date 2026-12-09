import { inspectWasm } from '../artifact/catalog.js';
import { LIMITS, buildKey, captureKey, enforce, parsePlan, safeInteger, sha256 } from '../contracts.js';
import { findMissingRanges } from '../analysis/reconstruct.js';
import { decodePage } from './page.js';

function duplicateMatches(old, event) {
  return old.cycle === event.cycle && old.offset === event.offset &&
    old.value === event.value && old.tick === event.tick;
}

function parseDescriptors(pages, end) {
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

export function parseDescriptor(descriptor) {
  enforce(descriptor?.schema === 'strain-evidence-1', 'unknown evidence descriptor');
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
    pages: parseDescriptors(descriptor.pages, lastSequence),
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

export function replayRawEvidence(input, binary, rawPage) {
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

  const events = Array.from(bySequence.values()).sort((a, b) => a.sequence - b.sequence);
  let previous;
  for (const event of events) {
    enforce(!previous || (previous.cycle <= event.cycle && previous.tick <= event.tick),
      'raw evidence goes backwards across pages at sequence ' + event.sequence);
    previous = event;
  }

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
    duplicates,
    pages: descriptor.pages.length,
    gaps: findMissingRanges(events, descriptor.lastSequence),
  };
}

export function auditProjection(replayed, indexed) {
  enforce(replayed.events.length === indexed.length, 'archive index has a different probe count');
  for (const [index, event] of replayed.events.entries()) {
    const stored = indexed[index];
    enforce(stored.sequence === event.sequence && duplicateMatches(stored, event),
      'archive index disagrees with raw evidence at sequence ' + event.sequence);
    enforce(event.sources.includes(stored.pageNo), 'archive index points to the wrong source page at ' + event.sequence);
  }
  return {
    captureId: replayed.capture.id,
    status: replayed.capture.status,
    build: replayed.capture.digest,
    pages: replayed.pages,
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
