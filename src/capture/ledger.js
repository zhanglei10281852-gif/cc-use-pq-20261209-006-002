import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { reconstruct } from '../analysis/reconstruct.js';
import { segmentForCycle, validateBenchEntries, validateProbeOrdering } from '../analysis/timing.js';
import { inspectWasm } from '../artifact/catalog.js';
import { LIMITS, buildKey, captureKey, enforce, parsePlan, safeInteger, sha256, u64Text } from '../contracts.js';
import { auditProjection, replayRawEvidence } from './audit.js';
import { benchEntryText, decodeBenchPacket } from './bench.js';
import { decodePage } from './page.js';
import { initialize, readTransaction, writeTransaction } from './schema.js';

function describe(row) {
  return {
    id: row.id,
    digest: row.digest,
    plan: JSON.parse(row.plan),
    lastSequence: row.last_sequence,
    status: row.last_sequence === null ? 'open' : 'sealed',
  };
}

function isSameEvent(stored, record) {
  return stored.cycle === record.cycle && stored.site === record.offset &&
    stored.value === record.value && BigInt(stored.tick) === record.tick;
}

export class EvidenceLedger {
  #db;

  constructor(path, { writable = false } = {}) {
    this.#db = new DatabaseSync(path, { readOnly: !writable });
    try {
      initialize(this.#db, writable);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  #getCapture(id) {
    const row = this.#db.prepare('SELECT * FROM captures WHERE id = ?').get(captureKey(id));
    enforce(row, 'capture has not been declared: ' + id);
    return describe(row);
  }

  #getArtifact(digest) {
    const row = this.#db.prepare('SELECT bytes FROM artifacts WHERE digest = ?').get(buildKey(digest));
    enforce(row && sha256(row.bytes) === digest, 'build is absent or corrupted: ' + digest);
    return row.bytes;
  }

  register(binary) {
    const artifact = inspectWasm(binary);
    const saved = this.#db.prepare('INSERT OR IGNORE INTO artifacts (digest, bytes) VALUES (?, ?)')
      .run(artifact.digest, binary);
    if (saved.changes === 0) {
      this.#getArtifact(artifact.digest);
    }
    return artifact;
  }

  declare(id, digest, planInput) {
    captureKey(id);
    buildKey(digest);
    const plan = parsePlan(planInput);
    return writeTransaction(this.#db, () => {
      this.#getArtifact(digest);
      this.#db.prepare('INSERT OR IGNORE INTO captures (id, digest, plan) VALUES (?, ?, ?)')
        .run(id, digest, JSON.stringify(plan));
      const capture = this.#getCapture(id);
      enforce(capture.digest === digest && JSON.stringify(capture.plan) === JSON.stringify(plan),
        'capture declaration conflicts with archived identity');
      return capture;
    });
  }

  #pageLookup(id, pageNo) {
    return this.#db.prepare('SELECT hash, bytes FROM pages WHERE capture = ? AND page_no = ?').get(id, pageNo);
  }

  ingest(input) {
    const page = decodePage(input);
    return writeTransaction(this.#db, () => {
      const capture = this.#getCapture(page.captureId);
      enforce(capture.digest === page.digest, 'page build does not match the capture declaration');
      const priorPage = this.#pageLookup(capture.id, page.pageNo);
      if (priorPage) {
        enforce(priorPage.hash === page.sha && Buffer.from(priorPage.bytes).equals(page.bytes),
          'page number already holds different evidence');
        return { captureId: capture.id, pageNo: page.pageNo, sha: page.sha, status: 'duplicate', inserted: 0 };
      }
      enforce(capture.status === 'open', 'sealed capture cannot take new pages');

      const sites = new Set(inspectWasm(this.#getArtifact(capture.digest)).sites.map(site => site.offset));
      const lookup = this.#db.prepare('SELECT cycle, site, value, tick FROM events WHERE capture = ? AND sequence = ?');
      const insert = this.#db.prepare(`
        INSERT INTO events (capture, sequence, cycle, site, value, tick, page_no) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const last = page.records.at(-1).sequence;
      this.#db.prepare(`
        INSERT INTO pages (capture, page_no, hash, bytes, first_sequence, last_sequence) VALUES (?, ?, ?, ?, ?, ?)
      `).run(capture.id, page.pageNo, page.sha, page.bytes, page.records[0].sequence, last);

      let inserted = 0;
      for (const record of page.records) {
        enforce(sites.has(record.offset), 'record does not identify a probe call in declared build');
        enforce(record.cycle < capture.plan.samples.length, 'record cycle is outside the trial plan');
        const existing = lookup.get(capture.id, record.sequence);
        if (existing) {
          enforce(isSameEvent(existing, record), 'conflicting evidence at sequence ' + record.sequence);
        } else {
          insert.run(capture.id, record.sequence, record.cycle, record.offset, record.value,
            String(record.tick), page.pageNo);
          inserted++;
        }
      }
      this.#checkBoundaries(capture.id, page.records[0], page.records.at(-1));
      return { captureId: capture.id, pageNo: page.pageNo, sha: page.sha, status: 'accepted', inserted };
    });
  }

  #benchRows(id) {
    return this.#db.prepare(`
      SELECT sequence, kind, bench_time AS benchTime, cycle, tick, error, packet_no AS packetNo
        FROM bench_entries WHERE capture = ? ORDER BY sequence
    `).all(id).map(row => ({
      sequence: row.sequence,
      kind: row.kind,
      benchTime: BigInt(row.benchTime),
      cycle: row.cycle,
      tick: row.tick === null ? undefined : BigInt(row.tick),
      error: row.error === null ? undefined : BigInt(row.error),
      packetNo: row.packetNo,
    }));
  }

  #resets(id) {
    return this.#db.prepare(`
      SELECT cycle, bench_time AS benchTime FROM bench_entries
        WHERE capture = ? AND kind = 'reset' ORDER BY bench_time
    `).all(id).map(row => ({ cycle: row.cycle, benchTime: BigInt(row.benchTime) }));
  }

  #benchPacketLookup(id, packetNo) {
    return this.#db.prepare('SELECT hash, bytes FROM bench_packets WHERE capture = ? AND packet_no = ?')
      .get(id, packetNo);
  }

  ingestBench(input) {
    const packet = decodeBenchPacket(input);
    return writeTransaction(this.#db, () => {
      const capture = this.#getCapture(packet.captureId);
      enforce(capture.digest === packet.digest, 'bench packet build does not match the capture declaration');
      const prior = this.#benchPacketLookup(capture.id, packet.packetNo);
      if (prior) {
        enforce(prior.hash === packet.sha && Buffer.from(prior.bytes).equals(packet.bytes),
          'bench packet number already holds different evidence');
        return { captureId: capture.id, packetNo: packet.packetNo, sha: packet.sha, status: 'duplicate', inserted: 0 };
      }
      enforce(capture.status === 'open', 'sealed capture cannot take new bench packets');

      const lookup = this.#db.prepare(
        'SELECT kind, bench_time, cycle, tick, error FROM bench_entries WHERE capture = ? AND sequence = ?');
      const last = packet.entries.at(-1).sequence;
      this.#db.prepare(`
        INSERT INTO bench_packets (capture, packet_no, hash, bytes, first_sequence, last_sequence)
          VALUES (?, ?, ?, ?, ?, ?)
      `).run(capture.id, packet.packetNo, packet.sha, packet.bytes, packet.entries[0].sequence, last);
      const insert = this.#db.prepare(`
        INSERT INTO bench_entries (capture, sequence, kind, bench_time, cycle, tick, error, packet_no)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let inserted = 0;
      for (const entry of packet.entries) {
        const existing = lookup.get(capture.id, entry.sequence);
        if (existing) {
          const same = existing.kind === entry.kind && BigInt(existing.bench_time) === entry.benchTime &&
            existing.cycle === (entry.cycle ?? null) &&
            (existing.tick === null ? entry.tick === undefined : BigInt(existing.tick) === entry.tick) &&
            (existing.error === null ? entry.error === undefined : BigInt(existing.error) === entry.error);
          enforce(same, 'conflicting bench evidence at entry sequence ' + entry.sequence);
        } else {
          insert.run(capture.id, entry.sequence, entry.kind, String(entry.benchTime),
            entry.cycle ?? null, entry.tick === undefined ? null : String(entry.tick),
            entry.error === undefined ? null : String(entry.error), packet.packetNo);
          inserted++;
        }
      }
      validateBenchEntries(this.#benchRows(capture.id), capture.plan.samples.length);
      this.#validateProbeArchive(capture.id);
      return { captureId: capture.id, packetNo: packet.packetNo, sha: packet.sha, status: 'accepted', inserted };
    });
  }

  #validateProbeArchive(id) {
    const resets = this.#resets(id);
    const rows = this.#db.prepare(`
      SELECT sequence, cycle, tick FROM events WHERE capture = ? ORDER BY sequence
    `).all(id).map(row => ({ sequence: row.sequence, cycle: row.cycle, tick: BigInt(row.tick) }));
    validateProbeOrdering(rows, resets);
  }

  #checkBoundaries(id, first, last) {
    const resets = this.#resets(id);
    const before = this.#db.prepare(`
      SELECT sequence, cycle, tick FROM events WHERE capture = ? AND sequence < ? ORDER BY sequence DESC LIMIT 1
    `).get(id, first.sequence);
    const after = this.#db.prepare(`
      SELECT sequence, cycle, tick FROM events WHERE capture = ? AND sequence > ? ORDER BY sequence LIMIT 1
    `).get(id, last.sequence);
    // Cycle order is global across the whole capture; only the board tick may restart at a reset.
    enforce(!before || before.cycle <= first.cycle, 'new page goes backwards from earlier evidence');
    enforce(!after || last.cycle <= after.cycle, 'new page advances beyond later evidence');
    if (!before || segmentForCycle(before.cycle, resets) === segmentForCycle(first.cycle, resets)) {
      enforce(!before || BigInt(before.tick) <= first.tick, 'new page goes backwards from earlier evidence');
    }
    if (!after || segmentForCycle(last.cycle, resets) === segmentForCycle(after.cycle, resets)) {
      enforce(!after || last.tick <= BigInt(after.tick), 'new page advances beyond later evidence');
    }
  }

  seal(id, lastSequence) {
    safeInteger(lastSequence, 0, LIMITS.captureRecords, 'last sequence');
    return writeTransaction(this.#db, () => {
      const capture = this.#getCapture(id);
      if (capture.status === 'sealed') {
        enforce(capture.lastSequence === lastSequence, 'sealed capture has a different ending sequence');
        return capture;
      }
      const { last } = this.#db.prepare('SELECT max(sequence) AS last FROM events WHERE capture = ?').get(id);
      enforce(last === null || last <= lastSequence, 'ending sequence excludes archived evidence');
      this.#db.prepare('UPDATE captures SET last_sequence = ? WHERE id = ?').run(lastSequence, id);
      return this.#getCapture(id);
    });
  }

  snapshot(id) {
    return this.snapshots([id])[0];
  }

  #indexedEvents(id) {
    const events = this.#db.prepare(`
      SELECT sequence, cycle, site AS offset, value, tick, page_no AS pageNo FROM events
        WHERE capture = ? ORDER BY sequence
    `).all(id);
    for (const event of events) {
      event.tick = BigInt(event.tick);
    }
    return events;
  }

  snapshots(ids) {
    return readTransaction(this.#db, () => ids.map(id => {
      const capture = this.#getCapture(id);
      const artifact = inspectWasm(this.#getArtifact(capture.digest));
      return { capture, artifact, events: this.#indexedEvents(capture.id), bench: this.#benchRows(capture.id) };
    }));
  }

  #reviewBasis(id) {
    const pages = this.#db.prepare(`
      SELECT page_no AS packet, hash, first_sequence AS first, last_sequence AS last
        FROM pages WHERE capture = ? ORDER BY page_no
    `).all(id).map(row => ({ kind: 'probe', ...row }));
    const benchPackets = this.#db.prepare(`
      SELECT packet_no AS packet, hash, first_sequence AS first, last_sequence AS last
        FROM bench_packets WHERE capture = ? ORDER BY packet_no
    `).all(id).map(row => ({ kind: 'bench', ...row }));
    const packets = [...pages, ...benchPackets].sort((a, b) =>
      a.kind === b.kind ? a.packet - b.packet : a.kind.localeCompare(b.kind));
    const basis = { captureId: id, packets };
    const basisDigest = createHash('sha256').update(JSON.stringify(basis)).digest('hex');
    return { basis, basisDigest };
  }

  beginReview(id) {
    captureKey(id);
    return readTransaction(this.#db, () => {
      const capture = this.#getCapture(id);
      const artifact = inspectWasm(this.#getArtifact(capture.digest));
      const snapshot = { capture, artifact, events: this.#indexedEvents(capture.id), bench: this.#benchRows(capture.id) };
      const { basis, basisDigest } = this.#reviewBasis(capture.id);
      return { snapshot, basis, basisDigest, report: reconstruct(snapshot) };
    });
  }

  recordReview(id, basisDigest, verdict, createdBenchTime) {
    captureKey(id);
    buildKey(basisDigest);
    const created = createdBenchTime === null || createdBenchTime === undefined
      ? null : String(u64Text(createdBenchTime, 'review bench time'));
    return writeTransaction(this.#db, () => {
      const capture = this.#getCapture(id);
      const current = this.#reviewBasis(capture.id);
      enforce(current.basisDigest === basisDigest,
        'the evidence archive changed before the review could be recorded');
      const next = (this.#db.prepare('SELECT max(review_no) AS last FROM reviews WHERE capture = ?')
        .get(capture.id).last ?? 0) + 1;
      safeInteger(next, 1, LIMITS.reviews, 'review number');
      this.#db.prepare(`
        INSERT INTO reviews (capture, review_no, created_bench_time, basis_digest, basis, verdict)
          VALUES (?, ?, ?, ?, ?, ?)
      `).run(capture.id, next, created, basisDigest, JSON.stringify(current.basis), JSON.stringify(verdict));
      return this.getReview(capture.id, next);
    });
  }

  review(id, reviewNo) {
    captureKey(id);
    safeInteger(reviewNo, 1, LIMITS.reviews, 'review number');
    return readTransaction(this.#db, () => this.getReview(id, reviewNo));
  }

  getReview(id, reviewNo) {
    const row = this.#db.prepare('SELECT * FROM reviews WHERE capture = ? AND review_no = ?').get(id, reviewNo);
    enforce(row, 'review has not been recorded: ' + reviewNo);
    return {
      reviewNo: row.review_no,
      createdBenchTime: row.created_bench_time,
      basisDigest: row.basis_digest,
      basis: JSON.parse(row.basis),
      verdict: JSON.parse(row.verdict),
    };
  }

  listReviews(id) {
    captureKey(id);
    return readTransaction(this.#db, () => {
      this.#getCapture(id);
      return this.#db.prepare('SELECT review_no AS reviewNo FROM reviews WHERE capture = ? ORDER BY review_no')
        .all(id).map(row => this.getReview(id, row.reviewNo));
    });
  }

  readOriginals(id, read) {
    return readTransaction(this.#db, () => {
      const capture = this.#getCapture(id);
      const pages = this.#db.prepare(`
        SELECT page_no AS number, hash AS digest, first_sequence AS first, last_sequence AS last
          FROM pages WHERE capture = ? ORDER BY page_no
      `).all(capture.id);
      const benchPackets = this.#db.prepare(`
        SELECT packet_no AS number, hash AS digest, first_sequence AS first, last_sequence AS last
          FROM bench_packets WHERE capture = ? ORDER BY packet_no
      `).all(capture.id);
      return read({
        descriptor: {
          schema: 'strain-evidence-2',
          captureId: capture.id,
          build: capture.digest,
          plan: capture.plan,
          lastSequence: capture.lastSequence,
          pages,
          benchPackets,
        },
        binary: this.#getArtifact(capture.digest),
        rawPage: number => this.rawPage(capture.id, number),
        rawBenchPacket: number => this.rawBenchPacket(capture.id, number),
        indexed: this.#indexedEvents(capture.id),
        bench: this.#benchRows(capture.id),
      });
    });
  }

  audit(id) {
    return this.readOriginals(id, ({ descriptor, binary, rawPage, rawBenchPacket, indexed, bench }) =>
      auditProjection(
        replayRawEvidence(descriptor, binary, rawPage, rawBenchPacket), indexed, bench));
  }

  evidence(id, sequence) {
    return readTransaction(this.#db, () => {
      const capture = this.#getCapture(id);
      safeInteger(sequence, 1, LIMITS.captureRecords, 'sequence');
      const pages = this.#db.prepare(`
        SELECT page_no, hash, bytes FROM pages
          WHERE capture = ? AND first_sequence <= ? AND last_sequence >= ? ORDER BY page_no
      `).all(capture.id, sequence, sequence);
      return pages.map(page => {
        const decoded = decodePage(page.bytes);
        enforce(decoded.sha === page.hash, 'archived raw page hash changed');
        return { pageNo: page.page_no, sha: page.hash, record: decoded.records.find(record => record.sequence === sequence) };
      });
    });
  }

  rawPage(id, pageNo) {
    const page = this.#pageLookup(captureKey(id), safeInteger(pageNo, 1, LIMITS.capturePages, 'page number'));
    enforce(page && sha256(page.bytes) === page.hash, 'page is absent or corrupted');
    return Buffer.from(page.bytes);
  }

  rawBenchPacket(id, packetNo) {
    const packet = this.#benchPacketLookup(captureKey(id),
      safeInteger(packetNo, 1, LIMITS.benchPackets, 'bench packet number'));
    enforce(packet && sha256(packet.bytes) === packet.hash, 'bench packet is absent or corrupted');
    return Buffer.from(packet.bytes);
  }

  benchEvidence(id, sequence) {
    return readTransaction(this.#db, () => {
      const capture = this.#getCapture(id);
      safeInteger(sequence, 1, LIMITS.benchEntries, 'bench entry sequence');
      const packets = this.#db.prepare(`
        SELECT packet_no, hash, bytes FROM bench_packets
          WHERE capture = ? AND first_sequence <= ? AND last_sequence >= ? ORDER BY packet_no
      `).all(capture.id, sequence, sequence);
      return packets.map(packet => {
        const decoded = decodeBenchPacket(packet.bytes);
        enforce(decoded.sha === packet.hash, 'archived bench packet hash changed');
        return {
          packetNo: packet.packet_no,
          sha: packet.hash,
          entry: benchEntryText(decoded.entries.find(entry => entry.sequence === sequence)),
        };
      });
    });
  }
}
