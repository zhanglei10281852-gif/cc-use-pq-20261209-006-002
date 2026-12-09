import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const roots = ['../bin/', '../src/', '../tests/'];
let checked = 0;
for (const root of roots) {
  const directory = new URL(root, import.meta.url);
  const entries = readdirSync(directory, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.js')) {
      const result = spawnSync(process.execPath, ['--check', entry.parentPath + '/' + entry.name], {
        stdio: 'inherit',
      });
      if (result.error) {
        throw result.error;
      }
      if (result.status !== 0) {
        process.exit(result.status ?? 1);
      }
      checked++;
    }
  }
}
console.log('Checked ' + checked + ' JavaScript files in ' + fileURLToPath(new URL('..', import.meta.url)));
