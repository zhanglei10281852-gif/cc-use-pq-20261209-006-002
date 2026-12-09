import { crc32 } from 'node:zlib';
import { LIMITS, buildKey, captureKey, enforce, i32, safeInteger, sha256 } from '../contracts.js';

const HEADER_BYTES = 64;
const RECORD_BYTES = 24;
const CHECKSUM_BYTES = 4;
const MAGIC = Buffer.from('SPG1', 'ascii');
const MAX_TICK = 0xffffffffffffffffn;

export const maxPageBytes = HEADER_BYTES + RECORD_BYTES * LIMITS.pageRecords + CHECKSUM_BYTES;

function tickBigInt(tick) {
  enforce(typeof tick === 'bigint' && tick >= 0n && tick <= MAX_TICK, 'tick is outside its unsigned 64-bit range');
  return tick;
}

function checkRecord(record, previous) {
  safeInteger(record.sequence, 1, LIMITS.captureRecords, 'sequence');
  safeInteger(record.cycle, 0, LIMITS.trialSamples - 1, 'cycle');
  safeInteger(record.offset, 8, LIMITS.binaryBytes - 1, 'Wasm call offset');
  i32(record.value, 'probe value');
  tickBigInt(record.tick);
  if (previous) {
    enforce(record.sequence === previous.sequence + 1, 'nonconsecutive page sequence');
    enforce(record.cycle >= previous.cycle, 'cycle goes backwards inside a page');
    enforce(record.tick >= previous.tick, 'tick goes backwards inside a page');
  }
}

export function encodePage({ captureId, digest, pageNo, records }) {
  captureKey(captureId);
  buildKey(digest);
  safeInteger(pageNo, 1, LIMITS.capturePages, 'page number');
  enforce(Array.isArray(records), 'page records must be an array');
  const count = safeInteger(records.length, 1, LIMITS.pageRecords, 'page record count');
  const bytes = Buffer.alloc(HEADER_BYTES + count * RECORD_BYTES + CHECKSUM_BYTES);
  MAGIC.copy(bytes);
  bytes.writeUInt16LE(HEADER_BYTES, 4);
  bytes.writeUInt16LE(count, 6);
  Buffer.from(captureId, 'hex').copy(bytes, 8);
  Buffer.from(digest, 'hex').copy(bytes, 24);
  bytes.writeUInt32LE(pageNo, 56);
  bytes.writeUInt32LE(records[0].sequence, 60);
  let previous;

  for (const [index, record] of records.entries()) {
    checkRecord(record, previous);
    const at = HEADER_BYTES + index * RECORD_BYTES;
    bytes.writeUInt32LE(record.sequence, at);
    bytes.writeUInt32LE(record.cycle, at + 4);
    bytes.writeUInt32LE(record.offset, at + 8);
    bytes.writeInt32LE(record.value, at + 12);
    bytes.writeBigUInt64LE(record.tick, at + 16);
    previous = record;
  }
  const end = bytes.length - CHECKSUM_BYTES;
  bytes.writeUInt32LE(crc32(bytes.subarray(0, end)), end);
  return bytes;
}

export function decodePage(input) {
  enforce(input instanceof Uint8Array && input.length <= maxPageBytes, 'oversized trace page');
  const bytes = Buffer.from(input);
  enforce(bytes.length >= HEADER_BYTES + CHECKSUM_BYTES, 'truncated trace page');
  enforce(bytes.subarray(0, 4).equals(MAGIC) && bytes.readUInt16LE(4) === HEADER_BYTES,
    'unsupported trace page header');
  const count = safeInteger(bytes.readUInt16LE(6), 1, LIMITS.pageRecords, 'page record count');
  const end = HEADER_BYTES + count * RECORD_BYTES;
  enforce(bytes.length === end + CHECKSUM_BYTES, 'trace page length does not match its record count');
  enforce(crc32(bytes.subarray(0, end)) === bytes.readUInt32LE(end), 'trace page checksum mismatch');

  const captureId = bytes.toString('hex', 8, 24);
  const digest = bytes.toString('hex', 24, 56);
  const pageNo = safeInteger(bytes.readUInt32LE(56), 1, LIMITS.capturePages, 'page number');
  const first = bytes.readUInt32LE(60);
  const records = [];
  for (let at = HEADER_BYTES; at < end; at += RECORD_BYTES) {
    const record = {
      sequence: bytes.readUInt32LE(at),
      cycle: bytes.readUInt32LE(at + 4),
      offset: bytes.readUInt32LE(at + 8),
      value: bytes.readInt32LE(at + 12),
      tick: bytes.readBigUInt64LE(at + 16),
    };
    checkRecord(record, records.at(-1));
    records.push(record);
  }
  enforce(records[0].sequence === first, 'page header does not match first sequence');
  return { captureId, digest, pageNo, records, bytes, sha: sha256(bytes) };
}
