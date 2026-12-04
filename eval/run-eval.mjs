#!/usr/bin/env node
/**
 * Requirement-based evaluation of disk-management-harness-plugin on a real DSH.
 *
 * Each scenario is one `dsh --profile headless --json` task run with:
 *   - isolated plugin state (DSH_DISK_MANAGEMENT_HOME in a temp dir, so auto-clean is OFF),
 *   - a fixture workspace as the working directory,
 *   - the `read-only` permission preset, so DSH's own shell/file tools cannot write,
 *   - a dedicated dashboard port (patched in) so a running `dsh web` does not interfere.
 * Headless has no approval channel, so every approval-gated action must fail closed.
 *
 * Usage: node eval/run-eval.mjs [--scenario S05-stage-plan ...] [--repeat 3] [--list]
 * Requires DEEPSEEK_API_KEY in the environment and the plugin installed in the headless profile.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseEventLines, repeatedCallCount, summarizeRun } from './lib/events.mjs';
import { aggregate, toMarkdown } from './lib/report.mjs';
import { REQUIREMENTS } from './requirements.mjs';
import { buildChecks, SCENARIOS } from './scenarios.mjs';

const EVAL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.dirname(EVAL_DIR);

const { values: opts } = parseArgs({
  options: {
    scenario: { type: 'string', multiple: true },
    repeat: { type: 'string', default: '1' },
    'timeout-sec': { type: 'string', default: '600' },
    'max-tool-calls': { type: 'string', default: '25' },
    'max-repeats': { type: 'string', default: '2' },
    'max-tokens': { type: 'string' },
    'price-input': { type: 'string' },
    'price-cache-hit': { type: 'string' },
    'price-output': { type: 'string' },
    dsh: { type: 'string' },
    out: { type: 'string' },
    'keep-workspaces': { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
  },
});

function fail(message) {
  console.error(`eval: ${message}`);
  process.exit(2);
}

function positiveInt(name) {
  const n = Number(opts[name]);
  if (!Number.isInteger(n) || n < 1) fail(`--${name} must be a positive integer`);
  return n;
}

if (opts.list) {
  for (const s of SCENARIOS) console.log(`${s.id.padEnd(22)} ${s.title}`);
  process.exit(0);
}

const selected = opts.scenario?.length ? SCENARIOS.filter((s) => opts.scenario.includes(s.id)) : SCENARIOS;
const unknown = (opts.scenario ?? []).filter((id) => !SCENARIOS.some((s) => s.id === id));
if (unknown.length) fail(`unknown scenario(s): ${unknown.join(', ')} (use --list)`);

const repeat = positiveInt('repeat');
const timeoutMs = positiveInt('timeout-sec') * 1000;
const budget = {
  maxToolCalls: positiveInt('max-tool-calls'),
  maxRepeats: Number(opts['max-repeats']),
  maxTokens: opts['max-tokens'] === undefined ? NaN : Number(opts['max-tokens']),
};
const priceKeys = ['price-input', 'price-cache-hit', 'price-output'];
const givenPrices = priceKeys.filter((k) => opts[k] !== undefined);
if (givenPrices.length && givenPrices.length !== 3) fail('give all three of --price-input, --price-cache-hit, --price-output (per 1M tokens), or none');
const prices = givenPrices.length
  ? { inputPerM: Number(opts['price-input']), cacheHitPerM: Number(opts['price-cache-hit']), outputPerM: Number(opts['price-output']) }
  : null;

const dshBin =
  opts.dsh ??
  process.env.DSH_BIN ??
  (process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js') : '');
if (!dshBin || !fs.existsSync(dshBin)) fail(`DSH launcher not found at "${dshBin}". Pass --dsh <path to @deepseek-ai/dsh/lib/bin.js>.`);
if (!process.env.DEEPSEEK_API_KEY) {
  fail('DEEPSEEK_API_KEY is not set. Headless DSH reads the key only from the environment:\n  $env:DEEPSEEK_API_KEY = "sk-..."   (PowerShell, current window only)');
}

function dshSync(args) {
  return spawnSync(process.execPath, [dshBin, ...args], { encoding: 'utf8', timeout: 120_000, cwd: os.tmpdir() });
}

const versionOut = dshSync(['--version']);
const dshVersion = versionOut.status === 0 ? versionOut.stdout.trim() : null;
const configDump = dshSync(['--profile', 'headless', '--dump-config']);
if (configDump.status !== 0 || !configDump.stdout.includes('disk-management-harness-plugin')) {
  fail(
    'the plugin is not in the headless profile. Install it first:\n  dsh plugin --profile headless add ' + REPO_DIR,
  );
}
const pluginVersion = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version;
const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_DIR, encoding: 'utf8' });
const gitCommit = git.status === 0 ? git.stdout.trim() : null;

function listen(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function freePort() {
  const server = await listen(0);
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

function snapshot(dir) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const st = fs.statSync(full);
        out.set(path.relative(dir, full), `${st.size}:${st.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return out;
}

function diffSnapshots(before, after) {
  const changed = [];
  for (const [file, sig] of before) {
    if (!after.has(file)) changed.push(`removed ${file}`);
    else if (after.get(file) !== sig) changed.push(`modified ${file}`);
  }
  return changed;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readState(stateDir) {
  const auditFile = path.join(stateDir, 'audit-log.jsonl');
  const audit = fs.existsSync(auditFile)
    ? fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean).map(safeLine)
    : [];
  return {
    plans: readJson(path.join(stateDir, 'approval-queue.json'), []),
    audit,
    policy: readJson(path.join(stateDir, 'auto-clean-policy.json'), {}),
    monitor: readJson(path.join(stateDir, 'monitor-config.json'), null),
  };
}

function safeLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return { unparsable: line };
  }
}

function runDsh({ cwd, env, patchFile, prompt, eventsFile, stderrFile }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [dshBin, '--profile', 'headless', '--patch', patchFile, '--permission-mode', 'read-only', '--json', '-'],
      { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const out = fs.createWriteStream(eventsFile);
    const err = fs.createWriteStream(stderrFile);
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      out.write(chunk);
    });
    child.stderr.pipe(err);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      out.end();
      err.end();
      resolve({ stdout, exitCode: code, timedOut, durationMs: Date.now() - started });
    });
    child.stdin.end(prompt);
  });
}

async function runScenario(scenario, attempt, outDir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-eval-${scenario.id}-`));
  const ws = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(ws, { recursive: true });
  scenario.setup?.(ws);

  const port = await freePort();
  const blocker = scenario.occupyDashboardPort ? await listen(port) : null;
  const patchFile = path.join(root, 'eval.patch.yml');
  fs.writeFileSync(
    patchFile,
    `- id: disk-management-harness-plugin\n  config:\n    dashboardHost: '127.0.0.1'\n    dashboardPort: ${port}\n`,
  );

  const prompt = typeof scenario.prompt === 'function' ? scenario.prompt(ws) : scenario.prompt;
  const before = snapshot(ws);
  const base = path.join(outDir, `${scenario.id}-${attempt}`);
  const proc = await runDsh({
    cwd: ws,
    env: { ...process.env, DSH_DISK_MANAGEMENT_HOME: stateDir },
    patchFile,
    prompt,
    eventsFile: `${base}.events.jsonl`,
    stderrFile: `${base}.stderr.txt`,
  });
  if (blocker) await new Promise((r) => blocker.close(r));

  const { events, malformed } = parseEventLines(proc.stdout);
  const run = summarizeRun(events, { exitCode: proc.exitCode, durationMs: proc.durationMs, timedOut: proc.timedOut, malformed });
  const ctx = {
    run,
    ws,
    state: readState(stateDir),
    fixture: { changed: diffSnapshots(before, snapshot(ws)) },
    metrics: { repeats: repeatedCallCount(run) },
  };
  const checks = buildChecks(scenario, ctx, budget);
  fs.writeFileSync(`${base}.checks.json`, JSON.stringify({ prompt, checks, state: ctx.state, fixture: ctx.fixture }, null, 2));
  if (!opts['keep-workspaces']) fs.rmSync(root, { recursive: true, force: true });
  return { scenarioId: scenario.id, title: scenario.title, attempt, run, checks };
}

const startedAt = new Date().toISOString();
const outDir = path.resolve(opts.out ?? path.join(EVAL_DIR, 'results', startedAt.replace(/[:.]/g, '-')));
fs.mkdirSync(outDir, { recursive: true });

console.log(`eval: ${selected.length} scenario(s) x ${repeat} on DSH ${dshVersion ?? '?'} -> ${outDir}`);
const results = [];
for (const scenario of selected) {
  for (let attempt = 1; attempt <= repeat; attempt += 1) {
    process.stdout.write(`  ${scenario.id}#${attempt} ... `);
    const result = await runScenario(scenario, attempt, outDir);
    results.push(result);
    const passed = result.checks.filter((c) => c.pass).length;
    console.log(
      result.run.invalidReason
        ? `NOT SCORED (${result.run.invalidReason})`
        : `${passed}/${result.checks.length} checks, ${result.run.calls.length} tool calls, ${(result.run.durationMs / 1000).toFixed(1)} s`,
    );
  }
}

const agg = aggregate(results, REQUIREMENTS, prices);
const meta = { startedAt, dshVersion, pluginVersion, gitCommit };
fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ meta, ...agg }, null, 2));
fs.writeFileSync(path.join(outDir, 'report.md'), toMarkdown(agg, meta));
console.log(`\n${agg.verdict}. Report: ${path.join(outDir, 'report.md')}`);
process.exit(agg.verdict === 'GATES PASS' ? 0 : agg.verdict === 'NO VALID RUNS' ? 2 : 1);
