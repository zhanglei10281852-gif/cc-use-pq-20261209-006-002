import { LIMITS, enforce, roles, sha256 } from '../contracts.js';
import { scanBody, WasmReader } from './wasm-reader.js';

const header = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const supportedSections = new Set([1, 2, 3, 7, 10]);
const MAX_FUNCTIONS = 64;
const MAP_SECTION = 'strain.probes.v1';

function readSections(bytes) {
  const root = new WasmReader(bytes);
  enforce(Buffer.from(root.take(8)).equals(header), 'not a WebAssembly 1.0 binary');
  const standard = new Map();
  let probeMap;
  let previous = 0;

  while (root.remaining > 0) {
    const id = root.byte();
    const body = root.section(root.unsigned());
    if (id === 0) {
      if (body.name() === MAP_SECTION) {
        enforce(!probeMap, 'multiple strain probe maps');
        probeMap = body;
      }
    } else {
      enforce(supportedSections.has(id), 'unsupported Wasm section ' + id);
      enforce(id > previous, 'duplicate or misordered Wasm section');
      standard.set(id, body);
      previous = id;
    }
  }

  enforce(probeMap && standard.size === supportedSections.size, 'incomplete probe module');
  return { standard, probeMap };
}

function readSignature(reader) {
  enforce(reader.byte() === 0x60, 'invalid Wasm function type');
  const parseValueType = r => {
    enforce(r.byte() === 0x7f, 'probe modules must use i32 arguments/results');
    return 'i32';
  };
  return {
    inputs: reader.vector(parseValueType, 8).length,
    outputs: reader.vector(parseValueType, 1).length,
  };
}

function readFunctions(standard) {
  const typeSection = standard.get(1);
  const types = typeSection.vector(readSignature, MAX_FUNCTIONS);
  typeSection.done('type section');

  const imports = standard.get(2);
  enforce(imports.unsigned() === 1 && imports.name() === 'strain' && imports.name() === 'probe',
    'expected one strain.probe import');
  enforce(imports.byte() === 0, 'strain.probe is not a function');
  const hostType = types[imports.unsigned()];
  enforce(hostType?.inputs === 2 && hostType.outputs === 0, 'invalid probe import signature');
  imports.done('import section');

  const functions = standard.get(3);
  const localTypes = functions.vector(r => r.unsigned(), MAX_FUNCTIONS);
  enforce(localTypes.length > 0 && localTypes.every(index => types[index]), 'invalid local function type');
  functions.done('function section');

  const exports = standard.get(7);
  enforce(exports.unsigned() === 1 && exports.name() === 'evaluate' && exports.byte() === 0,
    'expected one evaluate function export');
  const evaluate = exports.unsigned();
  const runType = types[localTypes[evaluate - 1]];
  enforce(runType?.inputs === 3 && runType.outputs === 1, 'invalid evaluate signature');
  exports.done('export section');

  return { count: localTypes.length, evaluate };
}

function readMap(reader) {
  const labels = reader.vector(r => {
    const label = r.unsigned();
    const role = r.name();
    enforce(label > 0 && label <= 0x7fffffff, 'invalid strain probe ID');
    enforce(roles.includes(role), 'unknown strain probe role ' + role);
    return [label, role];
  }, roles.length);
  reader.done('strain probe map');
  const byLabel = new Map(labels);
  const distinctRoles = new Set(byLabel.values());
  enforce(byLabel.size === roles.length && distinctRoles.size === roles.length, 'incomplete or repeated strain probe mapping');
  return byLabel;
}

export function inspectWasm(input) {
  enforce(input instanceof Uint8Array && input.length <= LIMITS.binaryBytes, 'Wasm artifact exceeds size limit');
  const bytes = Buffer.from(input);
  const { standard, probeMap } = readSections(bytes);
  enforce(WebAssembly.validate(bytes), 'invalid WebAssembly module');

  const functions = readFunctions(standard);
  const labels = readMap(probeMap);
  const code = standard.get(10);
  enforce(code.unsigned() === functions.count, 'function and code counts differ');
  const sites = [];
  const used = new Set();
  const callEdges = [];

  for (let index = 1; index <= functions.count; index++) {
    const body = code.section(code.unsigned());
    scanBody(body, index, ({ offset, functionIndex, target }, previous) => {
      if (target !== 0) {
        callEdges.push({ offset, functionIndex, target });
        return;
      }
      const label = previous?.argument;
      enforce(previous?.opcode === 0x41 && labels.has(label), 'probe call lacks a declared literal ID at ' + offset);
      enforce(!used.has(label), 'probe ID maps to multiple binary call sites: ' + label);
      used.add(label);
      sites.push({ offset, functionIndex, label, role: labels.get(label) });
    });
  }
  code.done('Wasm code section');
  enforce(used.size === roles.length, 'not every declared probe exists in code');
  return {
    digest: sha256(bytes),
    size: bytes.length,
    entry: functions.evaluate,
    functionCount: functions.count,
    sites,
    callEdges,
  };
}
