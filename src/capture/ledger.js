import { DatabaseSync } from 'node:sqlite';
import { inspectWasm } from '../artifact/catalog.js';
import { LIMITS, buildKey, captureKey, enforce, parsePlan, safeInteger, sha256 } from '../contracts.js';
import { auditProjection, replayRawEvidence } from './audit.js';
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
          insert.run(capture.id, record.sequence, record.cycle, record.offset, record.value, String(record.tick), page.pageNo);
          inserted++;
        }
      }
      this.#checkBoundaries(capture.id, page.records[0], page.records.at(-1));
      return { captureId: capture.id, pageNo: page.pageNo, sha: page.sha, status: 'accepted', inserted };
    });
  }

  #checkBoundaries(id, first, last) {
    const before = this.#db.prepare(`
      SELECT cycle, tick FROM events WHERE capture = ? AND sequence < ? ORDER BY sequence DESC LIMIT 1
    `).get(id, first.sequence);
    const after = this.#db.prepare(`
      SELECT cycle, tick FROM events WHERE capture = ? AND sequence > ? ORDER BY sequence LIMIT 1
    `).get(id, last.sequence);
    enforce(!before || (before.cycle <= first.cycle && BigInt(before.tick) <= first.tick),
      'new page goes backwards from earlier evidence');
    enforce(!after || (last.cycle <= after.cycle && last.tick <= BigInt(after.tick)),
      'new page advances beyond later evidence');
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
      return { capture, artifact, events: this.#indexedEvents(capture.id) };
    }));
  }

  readOriginals(id, read) {
    return readTransaction(this.#db, () => {
      const capture = this.#getCapture(id);
      const pages = this.#db.prepare(`
        SELECT page_no AS number, hash AS digest, first_sequence AS first, last_sequence AS last
          FROM pages WHERE capture = ? ORDER BY page_no
      `).all(capture.id);
      return read({
        descriptor: {
          schema: 'strain-evidence-1',
          captureId: capture.id,
          build: capture.digest,
          plan: capture.plan,
          lastSequence: capture.lastSequence,
          pages,
        },
        binary: this.#getArtifact(capture.digest),
        rawPage: number => this.rawPage(capture.id, number),
        indexed: this.#indexedEvents(capture.id),
      });
    });
  }

  audit(id) {
    return this.readOriginals(id, ({ descriptor, binary, rawPage, indexed }) =>
      auditProjection(replayRawEvidence(descriptor, binary, rawPage), indexed));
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
}
