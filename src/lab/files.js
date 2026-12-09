import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeBundle(folder, capture) {
  mkdirSync(folder);
  const write = (path, bytes) => writeFileSync(join(folder, path), bytes, { flag: 'wx' });

  write('probe.wasm', capture.binary);
  write('plan.json', JSON.stringify(capture.plan, null, 2) + '\n');
  for (const [index, bytes] of capture.pages.entries()) {
    const filename = 'page-' + String(index + 1).padStart(4, '0') + '.spg';
    write(filename, bytes);
  }
  const manifest = {
    captureId: capture.captureId,
    build: capture.digest,
    pages: capture.pages.length,
    lastSequence: capture.lastSequence,
    program: 'probe.wasm',
    plan: 'plan.json',
  };
  write('capture.json', JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
