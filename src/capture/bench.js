import { crc32 } from 'node:zlib';
import { LIMITS, MAX_UNSIGNED_64, buildKey, captureKey, enforce, safeInteger, sha256 } from '../contracts.js';

const HEADER_BYTES = 64;
const ENTRY_BYTES = 32;
const CHECKSUM_BYTES = 4;
const MAGIC = Buffer.from('SBN1', 'ascii');

export const benchEntryKinds = Object.freeze({
  stimulus: 1,
  beacon: 2,
  reset: 3,
});

const kindCodes = new Map(Object.entries(benchEntryKinds).map(([kind, code]) => [code, kind]));

export const maxBenchPacketBytes = HEADER_BYTES + ENTRY_BYTES * LIMITS.benchPacketRecords + CHECKSUM_BYTES;

function u64(value, name) {
  enforce(typeof value === 'bigint' && value >= 0n && value <= MAX_UNSIGNED_64, name + ' is outside its unsigned 64-bit range');
  return value;
}

function checkEntry(entry, previous) {
  enforce(entry && typeof entry.kind === 'string' && kindCodes.has(benchEntryKinds[entry.kind]),
    'bench entry has an unknown kind');
  safeInteger(entry.sequence, 1, LIMITS.benchEntries, 'bench entry sequence');
  u64(entry.benchTime, 'bench time');
  if (previous) {
    enforce(entry.sequence === previous.sequence + 1, 'nonconsecutive bench entry sequence');
    enforce(entry.benchTime >= previous.benchTime, 'bench time goes backwards inside a packet');
  }
  if (entry.kind === 'beacon') {
    u64(entry.tick, 'board tick');
    u64(entry.error, 'beacon measurement error');
    enforce(entry.cycle === undefined, 'beacon entries do not carry a cycle');
  } else {
    safeInteger(entry.cycle, 0, LIMITS.trialSamples - 1, 'bench entry cycle');
    enforce(entry.tick === undefined && entry.error === undefined, 'only beacons carry board ticks and errors');
  }
}

export function encodeBenchPacket({ captureId, digest, packetNo, entries }) {
  captureKey(captureId);
  buildKey(digest);
  safeInteger(packetNo, 1, LIMITS.benchPackets, 'bench packet number');
  enforce(Array.isArray(entries), 'bench entries must be an array');
  const count = safeInteger(entries.length, 1, LIMITS.benchPacketRecords, 'bench entry count');
  const bytes = Buffer.alloc(HEADER_BYTES + count * ENTRY_BYTES + CHECKSUM_BYTES);
  MAGIC.copy(bytes);
  bytes.writeUInt16LE(HEADER_BYTES, 4);
  bytes.writeUInt16LE(count, 6);
  Buffer.from(captureId, 'hex').copy(bytes, 8);
  Buffer.from(digest, 'hex').copy(bytes, 24);
  bytes.writeUInt32LE(packetNo, 56);
  bytes.writeUInt32LE(entries[0].sequence, 60);
  let previous;

  for (const [index, entry] of entries.entries()) {
    checkEntry(entry, previous);
    const at = HEADER_BYTES + index * ENTRY_BYTES;
    bytes.writeUInt8(benchEntryKinds[entry.kind], at);
    bytes.writeUInt32LE(entry.sequence, at + 4);
    bytes.writeBigUInt64LE(entry.benchTime, at + 8);
    if (entry.kind === 'beacon') {
      bytes.writeBigUInt64LE(entry.tick, at + 16);
      bytes.writeBigUInt64LE(entry.error, at + 24);
    } else {
      bytes.writeUInt32LE(entry.cycle, at + 24);
    }
    previous = entry;
  }
  const end = bytes.length - CHECKSUM_BYTES;
  bytes.writeUInt32LE(crc32(bytes.subarray(0, end)), end);
  return bytes;
}

export function decodeBenchPacket(input) {
  enforce(input instanceof Uint8Array && input.length <= maxBenchPacketBytes, 'oversized bench packet');
  const bytes = Buffer.from(input);
  enforce(bytes.length >= HEADER_BYTES + CHECKSUM_BYTES, 'truncated bench packet');
  enforce(bytes.subarray(0, 4).equals(MAGIC) && bytes.readUInt16LE(4) === HEADER_BYTES,
    'unsupported bench packet header');
  const count = safeInteger(bytes.readUInt16LE(6), 1, LIMITS.benchPacketRecords, 'bench entry count');
  const end = HEADER_BYTES + count * ENTRY_BYTES;
  enforce(bytes.length === end + CHECKSUM_BYTES, 'bench packet length does not match its entry count');
  enforce(crc32(bytes.subarray(0, end)) === bytes.readUInt32LE(end), 'bench packet checksum mismatch');

  const captureId = bytes.toString('hex', 8, 24);
  const digest = bytes.toString('hex', 24, 56);
  const packetNo = safeInteger(bytes.readUInt32LE(56), 1, LIMITS.benchPackets, 'bench packet number');
  const first = bytes.readUInt32LE(60);
  const entries = [];
  for (let at = HEADER_BYTES; at < end; at += ENTRY_BYTES) {
    const code = bytes.readUInt8(at);
    const kind = kindCodes.get(code);
    enforce(kind, 'bench packet entry has an unsupported type code');
    const entry = {
      kind,
      sequence: bytes.readUInt32LE(at + 4),
      benchTime: bytes.readBigUInt64LE(at + 8),
    };
    if (kind === 'beacon') {
      entry.tick = bytes.readBigUInt64LE(at + 16);
      entry.error = bytes.readBigUInt64LE(at + 24);
    } else {
      entry.cycle = bytes.readUInt32LE(at + 24);
    }
    checkEntry(entry, entries.at(-1));
    entries.push(entry);
  }
  enforce(entries[0].sequence === first, 'bench packet header does not match its first entry sequence');
  return { captureId, digest, packetNo, entries, bytes, sha: sha256(bytes) };
}

export function benchEntryText(entry) {
  return {
    kind: entry.kind,
    sequence: entry.sequence,
    benchTime: String(entry.benchTime),
    ...(entry.kind === 'beacon'
      ? { tick: String(entry.tick), error: String(entry.error) }
      : { cycle: entry.cycle }),
  };
}
