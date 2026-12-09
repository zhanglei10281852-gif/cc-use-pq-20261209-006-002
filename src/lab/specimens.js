import { enforce, roles } from '../contracts.js';

function u32(value) {
  const bytes = [];
  do {
    const part = value & 127;
    value >>>= 7;
    bytes.push(part | (value > 0 ? 128 : 0));
  } while (value > 0);
  return bytes;
}

function s32(value) {
  const bytes = [];
  while (true) {
    const part = value & 127;
    value >>= 7;
    const done = (value === 0 && (part & 64) === 0) || (value === -1 && (part & 64) !== 0);
    bytes.push(part | (done ? 0 : 128));
    if (done) {
      return bytes;
    }
  }
}

function name(text) {
  const bytes = Buffer.from(text, 'utf8');
  return [...u32(bytes.length), ...bytes];
}

function section(id, payload) {
  return [id, ...u32(payload.length), ...payload];
}

function signature(inputs, results) {
  return [0x60, inputs, ...Array(inputs).fill(0x7f), results, ...Array(results).fill(0x7f)];
}

function functionBody(locals, instructions) {
  const body = [...(locals > 0 ? [1, locals, 0x7f] : [0]), ...instructions, 0x0b];
  return [...u32(body.length), ...body];
}

const get = slot => [0x20, ...u32(slot)];
const set = slot => [0x21, ...u32(slot)];
const constant = value => [0x41, ...s32(value)];
const call = index => [0x10, ...u32(index)];

const configurations = new Map([
  ['reference', { bias: 0, idStart: 11, pad: 0 }],
  ['candidate', { bias: 2, idStart: 141, pad: 7 }],
]);

function builder(config) {
  const labels = new Map(roles.map((role, index) => [role, config.idStart + index]));
  const observe = (role, value) => [...value, ...constant(labels.get(role)), ...call(0)];
  const output = (role, value) => [...observe(role, value), ...value, 0x0f];
  const types = [3, ...signature(2, 0), ...signature(2, 1), ...signature(3, 1)];
  const imports = [1, ...name('strain'), ...name('probe'), 0, 0];
  const functions = [2, 1, 2];
  const exports = [1, ...name('evaluate'), 0, 2];

  const classify = functionBody(0, [
    ...get(0), ...constant(20), 0x4e, 0x04, 0x40,
    ...output('alarm', constant(1)),
    0x0b,
    ...get(0), ...constant(12), 0x4c, 0x04, 0x40,
    ...output('clear', constant(0)),
    0x0b,
    ...observe('held', get(1)),
    ...get(1),
  ]);
  const evaluate = functionBody(2, [
    ...Array(config.pad).fill(0x01),
    ...observe('begin', get(0)),
    ...observe('prior', get(2)),
    ...observe('quality', get(1)),
    ...get(1), 0x45, 0x04, 0x40,
    ...observe('rejected', constant(-1)),
    ...constant(-1), ...set(4),
    0x05,
    ...get(0), ...constant(config.bias), 0x6a, ...set(3),
    ...observe('level', get(3)),
    ...get(3), ...get(2), ...call(1), ...set(4),
    0x0b,
    ...observe('end', get(4)),
    ...get(4),
  ]);
  const map = [roles.length, ...roles.flatMap(role => [...u32(labels.get(role)), ...name(role)])];

  return Buffer.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, types),
    ...section(2, imports),
    ...section(3, functions),
    ...section(7, exports),
    ...section(10, [2, ...classify, ...evaluate]),
    ...section(0, [...name('strain.probes.v1'), ...map]),
  ]);
}

export function specimen(name) {
  enforce(configurations.has(name), 'unknown laboratory specimen ' + name);
  return builder(configurations.get(name));
}

export function laboratoryPlan() {
  return {
    trial: 'inspection-bench',
    initial: 0,
    samples: [
      { key: 'baseline', raw: 5, valid: 1 },
      { key: 'rise', raw: 21, valid: 1 },
      { key: 'reset', raw: 7, valid: 1 },
      { key: 'fall', raw: 11, valid: 1 },
      { key: 'disconnected', raw: 30, valid: 0 },
      { key: 'ramp', raw: 18, valid: 1 },
      { key: 'steady', raw: 15, valid: 1 },
      { key: 'relaxed', raw: 7, valid: 1 },
    ],
  };
}
