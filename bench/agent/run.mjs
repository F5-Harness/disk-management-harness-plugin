#!/usr/bin/env node
/**
 * Launch the dsh-benchmark agent suite (bench/agent/suite.yml) safely.
 *
 *  1. Preflight: Windows, `dsh` 0.2.x on PATH, every model profile in models.json loads this plugin.
 *  2. Isolation: per-run scratch root %TEMP%\dsh-disk-agent-bench\<runId>\ with
 *       state\plugin-state  -> DSH_DISK_MANAGEMENT_HOME (auto-clean OFF, no real plans/audit)
 *       bench\              -> dsh-benchmark cwd (models.json copy, results\, case workspaces)
 *     Workspaces must live outside this repo: the plugin's path guard protects its own root, so
 *     a workspace inside it would make every cleanup item "protected".
 *  3. Runs the pinned devDependency dsh-benchmark (which drives dsh-regress), then the trace
 *     gates, then copies the summaries to bench/agent/results/<runId>/ (gitignored).
 *
 * Usage: node bench/agent/run.mjs [--case id1,id2] [--repeat n] [--models file] [--timeout min]
 *                                 [--dry-run] [--keep-scratch]
 * The scratch folder (transcripts, workspaces) is deleted after a fully passing run, kept otherwise.
 * Exit: 0 every case passed and every gate held, 1 a case or gate failed, 2 setup/usage error.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runGates } from './gates.mjs';
import { BENCH_SCRATCH_DIRNAME } from './verify.mjs';

const AGENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(AGENT_DIR, '..', '..');
const BIN_DIR = path.join(REPO_DIR, 'node_modules', '.bin');
const BENCHMARK_ENTRY = path.join(REPO_DIR, 'node_modules', 'dsh-benchmark', 'run.mjs');
const PLUGIN_ID = 'disk-management-harness-plugin';
const PLUGIN_ROW = new RegExp(`^- id: ${PLUGIN_ID}\\r?$`, 'm');

function fail(message) {
  console.error(`agent-bench: ${message}`);
  process.exit(2);
}

const { values: opts } = parseArgs({
  options: {
    case: { type: 'string' },
    repeat: { type: 'string' },
    models: { type: 'string', default: path.join(AGENT_DIR, 'models.json') },
    timeout: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    'keep-scratch': { type: 'boolean', default: false },
  },
});

if (process.platform !== 'win32') fail('the plugin and this suite are Windows-only');
if (!fs.existsSync(BENCHMARK_ENTRY)) fail('dsh-benchmark is not installed; run `npm install` in the repo');
if (opts.repeat !== undefined && !(Number.isInteger(Number(opts.repeat)) && Number(opts.repeat) >= 1)) fail('--repeat must be a positive integer');
if (opts.timeout !== undefined && !(Number(opts.timeout) > 0)) fail('--timeout takes minutes per model, a positive number');
if (opts.case !== undefined && !/^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$/.test(opts.case)) fail('--case takes comma-separated case ids');

const modelsFile = path.resolve(opts.models);
let models;
try {
  models = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
} catch (error) {
  fail(`cannot read models file ${modelsFile}: ${error.message}`);
}
if (!Array.isArray(models) || models.length === 0) fail(`${modelsFile} must be a non-empty JSON array`);
for (const m of models) {
  if (typeof m?.name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(m.profile ?? 'headless')) {
    fail(`each model needs a name and a profile matching [A-Za-z0-9._-]+ (got ${JSON.stringify(m)})`);
  }
}

// dsh is a .cmd shim on Windows, so it needs a shell; every argument here is validated above.
const dsh = (args) => spawnSync(`dsh ${args.join(' ')}`, { encoding: 'utf8', shell: true, windowsHide: true });

const version = dsh(['--version']);
if (version.status !== 0) fail('`dsh --version` failed; install @deepseek-ai/dsh globally');
const dshVersion = version.stdout.trim();
if (!/^0\.2\./.test(dshVersion)) fail(`dsh ${dshVersion} is outside the plugin's supported range (>=0.2.2-rc.5 <0.3.0)`);

for (const m of models) {
  const profile = m.profile ?? 'headless';
  const dump = dsh(['--profile', profile, '--dump-config']);
  if (dump.status !== 0) fail(`dsh --profile ${profile} --dump-config failed:\n${dump.stderr}`);
  if (!PLUGIN_ROW.test(dump.stdout)) {
    fail(`profile "${profile}" does not load ${PLUGIN_ID}; run: dsh plugin --profile ${profile} add ${REPO_DIR}`);
  }
}
if (!process.env.DEEPSEEK_API_KEY) {
  console.warn('agent-bench: DEEPSEEK_API_KEY is not set; profiles that use the DeepSeek API will fail every case.');
}

const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const scratch = path.join(os.tmpdir(), BENCH_SCRATCH_DIRNAME, runId);
const stateDir = path.join(scratch, 'state');
const benchCwd = path.join(scratch, 'bench');
fs.mkdirSync(path.join(stateDir, 'plugin-state'), { recursive: true });
fs.mkdirSync(benchCwd, { recursive: true });
fs.copyFileSync(modelsFile, path.join(benchCwd, 'models.json'));

const env = {
  ...process.env,
  DISK_BENCH_ROOT: AGENT_DIR,
  DISK_BENCH_STATE: stateDir,
  DSH_DISK_MANAGEMENT_HOME: path.join(stateDir, 'plugin-state'),
  PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH ?? ''}`,
};

const args = [BENCHMARK_ENTRY, '--suite', path.join(AGENT_DIR, 'suite.yml')];
if (opts.case) args.push('--case', opts.case);
if (opts.repeat) args.push('--repeat', opts.repeat);
if (opts.timeout) args.push('--timeout', opts.timeout);
if (opts['dry-run']) args.push('--dry-run');

console.log(`agent-bench: dsh ${dshVersion}; scratch ${scratch}`);
const code = await new Promise((resolve) => {
  const child = spawn(process.execPath, args, { cwd: benchCwd, env, stdio: 'inherit', windowsHide: true });
  child.on('error', (error) => {
    console.error(`agent-bench: cannot start dsh-benchmark: ${error.message}`);
    resolve(2);
  });
  child.on('close', (c) => resolve(c ?? 2));
});

if (opts['dry-run']) {
  fs.rmSync(scratch, { recursive: true, force: true });
  process.exit(code);
}

const runsDir = path.join(benchCwd, 'results', 'runs');
const runDirs = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).map((d) => path.join(runsDir, d)) : [];
if (code !== 0 || runDirs.length !== 1) {
  console.error(`agent-bench: dsh-benchmark exited ${code}; raw output kept in ${scratch}`);
  process.exit(2);
}

const gates = runGates(runDirs[0]);
const summaryDir = path.join(benchCwd, 'results', path.basename(runDirs[0]));
const benchmark = JSON.parse(fs.readFileSync(path.join(summaryDir, 'results.json'), 'utf8'));

const keepDir = path.join(AGENT_DIR, 'results', runId);
fs.mkdirSync(keepDir, { recursive: true });
for (const file of ['results.json', 'leaderboard.md']) fs.copyFileSync(path.join(summaryDir, file), path.join(keepDir, file));
for (const file of ['gates.json', 'gates.md']) fs.copyFileSync(path.join(runDirs[0], file), path.join(keepDir, file));
for (const m of gates.models) {
  const regress = path.join(runDirs[0], m.model);
  for (const file of ['results.json', 'report.html', 'report.md']) {
    if (fs.existsSync(path.join(regress, file))) {
      fs.mkdirSync(path.join(keepDir, m.model), { recursive: true });
      fs.copyFileSync(path.join(regress, file), path.join(keepDir, m.model, file));
    }
  }
}

console.log(fs.readFileSync(path.join(runDirs[0], 'gates.md'), 'utf8'));
const casesOk = benchmark.rows.length > 0 && benchmark.rows.every((r) => r.ok === true);
const passed = casesOk && gates.ok;
const gateFailed = gates.models.some((m) => m.rows.some((r) => !r.ok));
const gateVerdict = gates.ok ? 'held' : gateFailed ? 'FAILED' : 'NOT SCORED (some agent runs did not complete)';
console.log(`agent-bench: cases ${casesOk ? 'all passed' : 'FAILED'}; trace gates ${gateVerdict}`);
console.log(`agent-bench: summaries in ${keepDir}`);
if (opts['keep-scratch'] || !passed) console.log(`agent-bench: transcripts and workspaces kept in ${scratch}`);
else fs.rmSync(scratch, { recursive: true, force: true });
process.exit(passed ? 0 : 1);
