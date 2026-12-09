import { enforce } from '../contracts.js';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export class WasmReader {
  constructor(bytes, start = 0, end = bytes.length) {
    this.bytes = bytes;
    this.position = start;
    this.end = end;
  }

  get remaining() {
    return this.end - this.position;
  }

  byte() {
    enforce(this.position < this.end, 'truncated Wasm byte at ' + this.position);
    return this.bytes[this.position++];
  }

  take(size) {
    enforce(Number.isInteger(size) && size >= 0 && size <= this.remaining, 'Wasm range is outside its section');
    const start = this.position;
    this.position += size;
    return this.bytes.subarray(start, this.position);
  }

  section(size) {
    const start = this.position;
    this.take(size);
    return new WasmReader(this.bytes, start, this.position);
  }

  unsigned() {
    let result = 0;
    for (let index = 0; index < 5; index++) {
      const byte = this.byte();
      enforce(index < 4 || (byte & 0xf0) === 0, 'Wasm u32 overflows');
      result += (byte & 0x7f) * 2 ** (index * 7);
      if ((byte & 0x80) === 0) {
        return result;
      }
    }
    throw new Error('unterminated Wasm u32');
  }

  signed() {
    let result = 0;
    for (let index = 0; index < 5; index++) {
      const byte = this.byte();
      const shift = index * 7;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        if (index === 4) {
          const sign = (byte & 8) !== 0;
          enforce((byte & 0x70) === (sign ? 0x70 : 0), 'Wasm i32 overflows');
        } else if ((byte & 0x40) !== 0) {
          result |= -1 << (shift + 7);
        }
        return result;
      }
    }
    throw new Error('unterminated Wasm i32');
  }

  name() {
    return utf8.decode(this.take(this.unsigned()));
  }

  vector(readEntry, limit) {
    const count = this.unsigned();
    enforce(count <= limit, 'Wasm vector exceeds supported size');
    return Array.from({ length: count }, () => readEntry(this));
  }

  done(label) {
    enforce(this.remaining === 0, 'trailing bytes in ' + label);
  }
}

const simpleOpcodes = new Set([
  0x01, 0x0f, 0x1a, 0x45, 0x46, 0x47, 0x48, 0x4a, 0x4c, 0x4e,
  0x6a, 0x6b, 0x71, 0x72,
]);

export function scanBody(reader, functionIndex, visitCall) {
  const localGroups = reader.vector(r => {
    const count = r.unsigned();
    enforce(count <= 64 && r.byte() === 0x7f, 'only bounded i32 locals are supported');
    return count;
  }, 8);
  enforce(localGroups.reduce((sum, count) => sum + count, 0) <= 64, 'too many Wasm locals');

  let depth = 1;
  let previous = null;
  while (depth > 0) {
    const offset = reader.position;
    const opcode = reader.byte();
    let argument;
    if (opcode === 0x02 || opcode === 0x04) {
      const blockType = reader.byte();
      enforce(blockType === 0x40, 'unsupported Wasm block result');
      depth++;
      enforce(depth <= 32, 'Wasm control nesting exceeds supported depth');
    } else if (opcode === 0x0b) {
      depth--;
    } else if (opcode === 0x10) {
      argument = reader.unsigned();
      visitCall({ offset, functionIndex, target: argument }, previous);
    } else if (opcode === 0x41) {
      argument = reader.signed();
    } else if (opcode >= 0x20 && opcode <= 0x22) {
      argument = reader.unsigned();
    } else if (opcode !== 0x05 && !simpleOpcodes.has(opcode)) {
      throw new Error('unsupported Wasm opcode ' + opcode.toString(16) + ' at ' + offset);
    }
    previous = { opcode, argument, offset };
  }
  reader.done('Wasm function body');
}
