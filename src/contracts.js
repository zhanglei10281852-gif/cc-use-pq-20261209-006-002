import { createHash } from 'node:crypto';

export const LIMITS = Object.freeze({
  binaryBytes: 256 * 1024,
  pageRecords: 256,
  captureRecords: 64_000,
  capturePages: 4096,
  trialSamples: 8000,
  jsonBytes: 1024 * 1024,
});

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

export function parsePlan(plan) {
  enforce(plan !== null && typeof plan === 'object' && !Array.isArray(plan), 'trial plan must be an object');
  enforce(typeof plan.trial === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(plan.trial), 'invalid trial label');
  enforce(Array.isArray(plan.samples) && plan.samples.length > 0 && plan.samples.length <= LIMITS.trialSamples,
    'invalid trial sample count');
  const names = new Set();
  const initial = safeInteger(plan.initial, 0, 1, 'initial alarm state');
  const samples = plan.samples.map((sample, cycle) => {
    enforce(sample && typeof sample.key === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(sample.key), 'invalid sample key');
    enforce(!names.has(sample.key), 'duplicate sample key: ' + sample.key);
    names.add(sample.key);
    return {
      cycle,
      key: sample.key,
      raw: i32(sample.raw, 'sample raw input'),
      valid: safeInteger(sample.valid, 0, 1, 'sample quality'),
    };
  });
  return { trial: plan.trial, initial, samples };
}
