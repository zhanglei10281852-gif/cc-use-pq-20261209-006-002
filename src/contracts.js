import { createHash } from 'node:crypto';

export const LIMITS = Object.freeze({
  binaryBytes: 256 * 1024,
  pageRecords: 256,
  captureRecords: 64_000,
  capturePages: 4096,
  trialSamples: 8000,
  jsonBytes: 1024 * 1024,
  benchPacketRecords: 256,
  benchPackets: 4096,
  benchEntries: 64_000,
  reviews: 1024,
});

export const MAX_UNSIGNED_64 = 0xffffffffffffffffn;
export const DRIFT_SCALE = 1_000_000n;

export const roles = Object.freeze([
  'begin', 'prior', 'quality', 'level', 'alarm', 'clear', 'held', 'rejected', 'end',
]);

export const outcomes = Object.freeze({
  alarm: 1,
  clear: 0,
  held: null,
  rejected: -1,
});

export function enforce(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function captureKey(value) {
  enforce(typeof value === 'string' && /^[a-f0-9]{32}$/.test(value), 'capture ID must be 32 lowercase hex digits');
  return value;
}

export function buildKey(value) {
  enforce(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'build ID must be 64 lowercase hex digits');
  return value;
}

export function safeInteger(value, min, max, name) {
  enforce(Number.isInteger(value) && value >= min && value <= max, name + ' is outside its integer range');
  return value;
}

export function i32(value, name) {
  return safeInteger(value, -0x80000000, 0x7fffffff, name);
}

export function u64Text(value, name) {
  if (typeof value === 'bigint') {
    enforce(value >= 0n && value <= MAX_UNSIGNED_64, name + ' is outside its unsigned 64-bit range');
    return value;
  }
  enforce(typeof value === 'string' && /^[0-9]{1,20}$/.test(value), name + ' must be a decimal string');
  const parsed = BigInt(value);
  enforce(parsed <= MAX_UNSIGNED_64, name + ' is outside its unsigned 64-bit range');
  return parsed;
}

export function parseTiming(plan) {
  const timing = { limit: null, driftPpm: 0 };
  if (plan.timing === undefined) {
    return timing;
  }
  enforce(plan.timing !== null && typeof plan.timing === 'object' && !Array.isArray(plan.timing),
    'trial timing must be an object');
  timing.limit = plan.timing.limit === undefined || plan.timing.limit === null
    ? null : String(u64Text(plan.timing.limit, 'response time limit'));
  timing.driftPpm = safeInteger(plan.timing.driftPpm ?? 0, 0, Number(DRIFT_SCALE), 'instrument drift allowance');
  return timing;
}

export function parsePlan(plan) {
  enforce(plan !== null && typeof plan === 'object' && !Array.isArray(plan), 'trial plan must be an object');
  enforce(typeof plan.trial === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(plan.trial), 'invalid trial label');
  enforce(Array.isArray(plan.samples) && plan.samples.length > 0 && plan.samples.length <= LIMITS.trialSamples,
    'invalid trial sample count');
  const names = new Set();
  const initial = safeInteger(plan.initial, 0, 1, 'initial alarm state');
  const timing = parseTiming(plan);
  const samples = plan.samples.map((sample, cycle) => {
    enforce(sample && typeof sample.key === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(sample.key), 'invalid sample key');
    enforce(!names.has(sample.key), 'duplicate sample key: ' + sample.key);
    names.add(sample.key);
    const limit = sample.limit === undefined || sample.limit === null
      ? timing.limit : u64Text(sample.limit, 'sample response limit');
    return {
      cycle,
      key: sample.key,
      raw: i32(sample.raw, 'sample raw input'),
      valid: safeInteger(sample.valid, 0, 1, 'sample quality'),
      limit: limit === null ? null : String(limit),
    };
  });
  return { trial: plan.trial, initial, timing, samples };
}
