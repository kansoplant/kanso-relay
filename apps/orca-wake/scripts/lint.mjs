// Cross-platform lint: syntax-check every .mjs file with node --check.
// Replaces the POSIX shell for-loop, which fails under Windows cmd.exe.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = ['bin', 'src', 'test', 'scripts'];
let failed = false;
for (const dir of dirs) {
  for (const name of readdirSync(join(root, dir)).sort()) {
    if (!name.endsWith('.mjs')) continue;
    const file = join(root, dir, name);
    const result = spawnSync(process.execPath, ['--check', file], {
      stdio: 'inherit',
    });
    if (result.status !== 0) failed = true;
  }
}
process.exit(failed ? 1 : 0);
