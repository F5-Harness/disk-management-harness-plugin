import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const dryRun = process.argv.includes('--dry-run');

function main() {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const args = ['pack', '--pack-destination', DIST_DIR];
  if (dryRun) args.push('--dry-run');

  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', ...args], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  } else {
    execFileSync('npm', args, {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }
}

main();
