import os from 'node:os';
import path from 'node:path';
import { bench, do_not_optimize, group, run, summary } from 'mitata';
import { scanDevArtifacts } from '../lib/engine/dev-artifacts-scanner.js';
import { scanDuplicates } from '../lib/engine/duplicate-scanner.js';
import { normalizeWin, validateCleanupPath, validateScanPath } from '../lib/engine/path-guard.js';
import { PLUGIN_ROOT } from '../lib/engine/state-paths.js';
import { scanDirectoryTree } from '../lib/engine/tree-scanner.js';
import { PROFILES, defaultFixtureBase, ensureFixture } from './fixture.mjs';

const USAGE = `Usage: node bench/engine.bench.mjs [options]
  --profile <small|medium|large>  fixture size (default: medium)
  --dir <path>                    fixture base directory (default: ${defaultFixtureBase()})
  --filter <regex>                only run benchmarks whose name matches
  --json                          print mitata JSON results to stdout (logs go to stderr)
  --regenerate                    rebuild the fixture even if it is current
  --skip-verify                   time the scanners without checking their results first`;

function parseArgs(argv) {
  const out = { profile: 'medium', dir: defaultFixtureBase(), filter: undefined, json: false, regenerate: false, verify: true };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--profile') out.profile = value();
    else if (a === '--dir') out.dir = value();
    else if (a === '--filter') out.filter = new RegExp(value());
    else if (a === '--json') out.json = true;
    else if (a === '--regenerate') out.regenerate = true;
    else if (a === '--skip-verify') out.verify = false;
    else if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else throw new Error(`Unknown option ${a}\n${USAGE}`);
  }
  if (!PROFILES[out.profile]) throw new Error(`Unknown profile "${out.profile}"\n${USAGE}`);
  return out;
}

const SCAN_OPTIONS = {
  tree: { maxEntries: 250_000, topFiles: 40 },
  duplicates: (plan) => ({ minSizeBytes: plan.expected.duplicates.minSizeBytes, maxFiles: 150_000 }),
  devArtifacts: (plan) => ({ minBytes: plan.expected.devArtifacts.minBytes, maxDepth: 6 }),
};

function pathGuardCases(root, plan) {
  const sampleFiles = plan.files.filter((_, i) => i % Math.max(1, Math.floor(plan.files.length / 64)) === 0).slice(0, 64);
  const allowed = sampleFiles.map((f) => path.join(root, f.rel));
  const systemDrive = process.env.SystemDrive ?? 'C:';
  const blocked = [
    `${systemDrive}\\`,
    path.join(systemDrive + '\\', 'Windows', 'System32'),
    path.join(systemDrive + '\\', 'Program Files', 'Common Files'),
    '\\\\server\\share\\folder',
    PLUGIN_ROOT,
    path.join(PLUGIN_ROOT, 'lib'),
    os.homedir(),
  ];
  return { allowed, blocked };
}

function check(failures, label, actual, expected) {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
}

async function verify(root, plan, guard) {
  const failures = [];
  const exp = plan.expected;

  const tree = await scanDirectoryTree(root, SCAN_OPTIONS.tree);
  check(failures, 'tree.truncated', tree.truncated, false);
  check(failures, 'tree.totalFiles', tree.totalFiles, exp.tree.totalFiles);
  check(failures, 'tree.totalBytes', tree.totalBytes, exp.tree.totalBytes);
  check(failures, 'tree.totalDirs', tree.totalDirs, exp.tree.totalDirs);

  const dups = await scanDuplicates(root, SCAN_OPTIONS.duplicates(plan));
  check(failures, 'duplicates.truncated', dups.truncated, false);
  check(failures, 'duplicates.scannedFiles', dups.scannedFiles, exp.duplicates.scannedFiles);
  check(failures, 'duplicates.totalWastedBytes', dups.totalWastedBytes, exp.duplicates.totalWastedBytes);
  if (exp.duplicates.groups <= 120) check(failures, 'duplicates.groups', dups.duplicateGroups.length, exp.duplicates.groups);
  if (dups.duplicateGroups.some((g) => g.files.some((f) => /decoy\d+_\d\.bin$/.test(f.name)))) {
    failures.push('duplicates: a decoy (same size, head and tail; different middle) was reported as a duplicate');
  }

  const dev = await scanDevArtifacts(root, SCAN_OPTIONS.devArtifacts(plan));
  check(failures, 'devArtifacts.truncated', dev.truncated, false);
  check(failures, 'devArtifacts.count', dev.artifacts.length, exp.devArtifacts.count);
  check(failures, 'devArtifacts.totalBytes', dev.totalBytes, exp.devArtifacts.totalBytes);

  for (const p of guard.allowed) {
    const r = validateCleanupPath(p);
    if (!r.allowed) failures.push(`pathGuard: fixture path rejected (${r.reason}): ${p}`);
  }
  for (const p of guard.blocked) {
    const r = validateCleanupPath(p);
    if (r.allowed) failures.push(`pathGuard: protected path allowed: ${p}`);
  }
  return failures;
}

const opts = parseArgs(process.argv.slice(2));
const log = (m) => console.error(m);

const { root, plan, generated } = await ensureFixture(opts.profile, { base: opts.dir, regenerate: opts.regenerate, log });
const scanCheck = validateScanPath(root);
if (!scanCheck.allowed) throw new Error(`Fixture root is not scannable: ${scanCheck.reason}`);
const guard = pathGuardCases(root, plan);

log(
  `Profile ${opts.profile}: ${plan.expected.tree.totalFiles} files, ${plan.expected.tree.totalDirs} dirs, ` +
    `${(plan.expected.tree.totalBytes / 1048576).toFixed(1)} MiB${generated ? ' (freshly generated)' : ''}`,
);
log(`Node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${os.cpus().length} logical CPUs`);

if (opts.verify) {
  const failures = await verify(root, plan, guard);
  if (failures.length > 0) {
    log(`Verification FAILED (${failures.length}); not benchmarking wrong results:\n  - ${failures.join('\n  - ')}`);
    log('If the fixture is stale, rerun with --regenerate.');
    process.exit(1);
  }
  log('Verification passed: every scanner result matches the fixture plan.');
}
log('Timings are warm-cache: verification already pulled the tree into the OS file cache.\n');

group('scanners', () => {
  summary(() => {
    bench('scanDirectoryTree', async () => do_not_optimize(await scanDirectoryTree(root, SCAN_OPTIONS.tree)));
    bench('scanDevArtifacts', async () => do_not_optimize(await scanDevArtifacts(root, SCAN_OPTIONS.devArtifacts(plan))));
    bench('scanDuplicates', async () => do_not_optimize(await scanDuplicates(root, SCAN_OPTIONS.duplicates(plan))));
  });
});

group('path guard', () => {
  bench(`validateCleanupPath x${guard.allowed.length} allowed`, () => {
    for (const p of guard.allowed) do_not_optimize(validateCleanupPath(p));
  });
  bench(`validateCleanupPath x${guard.blocked.length} blocked`, () => {
    for (const p of guard.blocked) do_not_optimize(validateCleanupPath(p));
  });
  bench(`validateScanPath x${guard.allowed.length}`, () => {
    for (const p of guard.allowed) do_not_optimize(validateScanPath(p));
  });
  bench(`normalizeWin x${guard.allowed.length}`, () => {
    for (const p of guard.allowed) do_not_optimize(normalizeWin(p));
  });
});

await run({
  filter: opts.filter,
  format: opts.json ? 'json' : 'mitata',
  colors: !opts.json && process.stdout.isTTY === true,
});
