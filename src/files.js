import { openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { LIMITS, enforce } from './contracts.js';

export function readBounded(path, limit) {
  const fd = openSync(path, 'r');
  try {
    const stats = fstatSync(fd);
    enforce(stats.isFile() && stats.size <= limit, 'file exceeds size limit or is not regular: ' + path);
    const bytes = Buffer.alloc(stats.size);
    let count = 0;
    while (count < bytes.length) {
      const received = readSync(fd, bytes, count, bytes.length - count, null);
      enforce(received > 0, 'file truncated while reading: ' + path);
      count += received;
    }
    enforce(readSync(fd, Buffer.alloc(1), 0, 1, null) === 0, 'file grew while reading: ' + path);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function readJson(path) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readBounded(path, LIMITS.jsonBytes)));
}
