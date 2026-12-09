import { enforce } from '../contracts.js';

export function writeTransaction(database, work) {
  return transaction(database, 'BEGIN IMMEDIATE', work);
}

export function readTransaction(database, work) {
  return transaction(database, 'BEGIN', work);
}

function transaction(database, begin, work) {
  database.exec(begin);
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    if (database.isTransaction) {
      database.exec('ROLLBACK');
    }
    throw error;
  }
}

export function initialize(database, writable) {
  const schemaVersion = () => database.prepare('PRAGMA user_version').get().user_version;
  database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000');

  if (writable && schemaVersion() === 0) {
    database.exec('PRAGMA journal_mode = WAL');
  }
  if (writable && (schemaVersion() === 0 || schemaVersion() === 1)) {
    writeTransaction(database, () => {
      const version = schemaVersion();
      if (version === 0) {
        database.exec(`
          CREATE TABLE artifacts (
            digest TEXT PRIMARY KEY,
            bytes BLOB NOT NULL
          ) STRICT;

          CREATE TABLE captures (
            id TEXT PRIMARY KEY,
            digest TEXT NOT NULL REFERENCES artifacts(digest),
            plan TEXT NOT NULL,
            last_sequence INTEGER CHECK (last_sequence >= 0)
          ) STRICT;

          CREATE TABLE pages (
            capture TEXT NOT NULL REFERENCES captures(id),
            page_no INTEGER NOT NULL,
            hash TEXT NOT NULL,
            bytes BLOB NOT NULL,
            first_sequence INTEGER NOT NULL,
            last_sequence INTEGER NOT NULL,
            PRIMARY KEY(capture, page_no)
          ) STRICT;

          CREATE TABLE events (
            capture TEXT NOT NULL REFERENCES captures(id),
            sequence INTEGER NOT NULL,
            cycle INTEGER NOT NULL,
            site INTEGER NOT NULL,
            value INTEGER NOT NULL,
            tick TEXT NOT NULL,
            page_no INTEGER NOT NULL,
            PRIMARY KEY(capture, sequence),
            FOREIGN KEY(capture, page_no) REFERENCES pages(capture, page_no)
          ) STRICT;

          CREATE INDEX events_capture_cycle ON events(capture, cycle, sequence);
          CREATE INDEX pages_capture_sequence ON pages(capture, first_sequence, last_sequence);
        `);
      }
      database.exec(`
        CREATE TABLE bench_packets (
          capture TEXT NOT NULL REFERENCES captures(id),
          packet_no INTEGER NOT NULL,
          hash TEXT NOT NULL,
          bytes BLOB NOT NULL,
          first_sequence INTEGER NOT NULL,
          last_sequence INTEGER NOT NULL,
          PRIMARY KEY(capture, packet_no)
        ) STRICT;

        CREATE TABLE bench_entries (
          capture TEXT NOT NULL REFERENCES captures(id),
          sequence INTEGER NOT NULL,
          kind TEXT NOT NULL,
          bench_time TEXT NOT NULL,
          cycle INTEGER,
          tick TEXT,
          error TEXT,
          packet_no INTEGER NOT NULL,
          PRIMARY KEY(capture, sequence),
          FOREIGN KEY(capture, packet_no) REFERENCES bench_packets(capture, packet_no)
        ) STRICT;

        CREATE INDEX bench_entries_capture_kind ON bench_entries(capture, kind, sequence);

        CREATE TABLE reviews (
          capture TEXT NOT NULL REFERENCES captures(id),
          review_no INTEGER NOT NULL,
          created_bench_time TEXT,
          basis_digest TEXT NOT NULL,
          basis TEXT NOT NULL,
          verdict TEXT NOT NULL,
          PRIMARY KEY(capture, review_no)
        ) STRICT;

        PRAGMA user_version = 2
      `);
    });
  }
  enforce(schemaVersion() === 2, 'unknown evidence archive schema');
}
