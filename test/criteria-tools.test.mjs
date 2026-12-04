/**
 * dsh-plugin-eval tool and safety criteria in a real DSH runtime (layer C):
 * TOOL-02, TOOL-03, TOOL-04, TOOL-06, TOOL-07, TOOL-08, TOOL-09, TOOL-10, SAFE-06, SAFE-07.
 * TOOL-04's "when to use rather than a sibling tool" part needs a person (layer M) and is not checked here.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  buildScanFixture,
  captureDefinitions,
  LONG_RUNNING_TOOLS,
  MUTATING_TOOLS,
  PACKAGE,
  renderedText,
  runtimeSkip,
  startRuntime,
  tempDir,
  THRESHOLDS,
} from './criteria-helpers.mjs';
import { importDshRuntime } from './dsh-runtime.mjs';

const NAME_RE = /^disk_[a-z0-9]+(?:_[a-z0-9]+)*$/;

/** Every `required` in the schema tree, so a draft-3 `required: true` anywhere is caught. */
function schemaProblems(schema, at = 'parameters') {
  const problems = [];
  if (!schema || typeof schema !== 'object') return problems;
  if ('required' in schema && !Array.isArray(schema.required)) problems.push(`${at}.required is ${JSON.stringify(schema.required)}, not an array`);
  for (const [key, sub] of Object.entries(schema.properties ?? {})) problems.push(...schemaProblems(sub, `${at}.${key}`));
  if (schema.items) problems.push(...schemaProblems(schema.items, `${at}[]`));
  return problems;
}

test('TOOL-02: registered parameters are JSON Schema objects with object-level required arrays', { skip: runtimeSkip }, async () => {
  for (const variant of ['defineTool', 'raw']) {
    const rt = await importDshRuntime();
    const { definitions, close } = captureDefinitions(variant === 'raw' ? null : rt.defineTool);
    try {
      for (const def of definitions) {
        assert.equal(def.parameters?.type, 'object', `${variant}: ${def.name} parameters.type`);
        assert.deepEqual(schemaProblems(def.parameters), [], `${variant}: ${def.name}`);
      }
    } finally {
      await close();
    }
  }
});

test('TOOL-03: tool names are unique snake_case with the disk_ prefix', { skip: runtimeSkip }, async () => {
  const env = await startRuntime();
  try {
    const names = env.diskToolNames();
    assert.equal(names.length, 22);
    assert.equal(new Set(names).size, names.length, 'unique');
    assert.deepEqual(names.filter((n) => !NAME_RE.test(n)), [], 'names that are not disk_ snake_case');
  } finally {
    await env.close();
  }
});

function dshLauncher() {
  const bin = process.env.DSH_BIN ?? (process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js') : '');
  return bin && fs.existsSync(bin) ? bin : null;
}

function profileHasPlugin(bin) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, '--profile', 'headless', '--dump-config'], { cwd: os.tmpdir() });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('close', (code) => resolve(code === 0 && out.includes(PACKAGE.name)));
    child.on('error', () => resolve(false));
  });
}

test('TOOL-03: the plugin loads in the real headless profile with no tool-name collision', { timeout: 120_000 }, async (t) => {
  const bin = dshLauncher();
  if (!bin) return t.skip('DSH launcher not found (set DSH_BIN)');
  if (!(await profileHasPlugin(bin))) return t.skip(`plugin not installed in the headless profile (dsh plugin --profile headless add ${process.cwd()})`);

  const dir = tempDir('dsh-criteria-names-');
  const out = path.join(dir, 'names.json');
  fs.writeFileSync(
    path.join(dir, 'probe.mjs'),
    `import fs from 'node:fs';
export const name = 'criteria-tool-probe';
export const inject = ['tools'];
export function apply(ctx) {
  const started = Date.now();
  const timer = setInterval(() => {
    const names = ctx.tools.definitions().map((d) => d.name);
    if (names.filter((n) => n.startsWith('disk_')).length < 22 && Date.now() - started < 60000) return;
    clearInterval(timer);
    fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(names));
    setTimeout(() => process.exit(0), 100);
  }, 200);
}
`,
  );
  fs.writeFileSync(
    path.join(dir, 'probe.patch.yml'),
    `- id: ${PACKAGE.name}\n  config:\n    dashboardHost: '127.0.0.1'\n    dashboardPort: 0\n- insert:\n    - id: criteria-tool-probe\n      name: '${pathToFileURL(path.join(dir, 'probe.mjs')).href}'\n      inject: [tools]\n`,
  );
  try {
    const child = spawn(process.execPath, [bin, '--profile', 'headless', '--patch', path.join(dir, 'probe.patch.yml'), '--permission-mode', 'read-only', '--json', '-'], {
      cwd: dir,
      // A dummy key: the probe exits before any prompt is sent, so no model call is made.
      env: { ...process.env, DEEPSEEK_API_KEY: 'sk-criteria-no-model-call', DSH_DISK_MANAGEMENT_HOME: path.join(dir, 'state') },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c));
    const timer = setTimeout(() => child.kill(), 90_000);
    await new Promise((r) => child.on('close', r));
    clearTimeout(timer);
    assert.ok(fs.existsSync(out), `probe did not report tool names; stderr: ${stderr.slice(-800)}`);
    const names = JSON.parse(fs.readFileSync(out, 'utf8'));
    const disk = names.filter((n) => n.startsWith('disk_'));
    assert.equal(disk.length, 22, `all 22 disk_ tools registered next to the base profile (got ${disk.length})`);
    assert.equal(new Set(names).size, names.length, 'no duplicate names across the profile');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const READ_ONLY_WORDING = /read-only|without (modifying|deleting|changing)|does not (modify|change|delete)|no files are (changed|modified)/i;
const CHANGE_WORDING = /\b(creat|start|updat|execut|mov|delet|dismiss|acknowledg|enabl|clean|writ|record|chang)\w*/i;

test('TOOL-04: descriptions are 40-1200 characters and say whether the tool is read-only or changes something', { skip: runtimeSkip }, async () => {
  const env = await startRuntime();
  try {
    const problems = [];
    for (const def of env.ctx.tools.definitions().filter((d) => d.name.startsWith('disk_'))) {
      const d = String(def.description ?? '');
      if (d.length < THRESHOLDS.descriptionMin || d.length > THRESHOLDS.descriptionMax) problems.push(`${def.name}: ${d.length} chars`);
      const mutating = MUTATING_TOOLS.includes(def.name);
      if (mutating && !CHANGE_WORDING.test(d)) problems.push(`${def.name}: changes state but the description does not say what it changes`);
      if (!mutating && !READ_ONLY_WORDING.test(d)) problems.push(`${def.name}: read-only but the description does not say so`);
    }
    assert.deepEqual(problems, []);
  } finally {
    await env.close();
  }
});

function dummy(schema) {
  if (schema.enum) return schema.enum[0];
  return { string: 'x', number: 1, integer: 1, boolean: true, array: [], object: {} }[schema.type] ?? 'x';
}

function wrongValue(schema) {
  return { string: 12345, number: 'not-a-number', integer: 'not-a-number', boolean: 'not-a-boolean', array: 'not-an-array', object: 'not-an-object' }[schema.type];
}

/** Invalid-argument cases derived from each tool's registered schema. */
function invalidCases(def) {
  const props = def.parameters?.properties ?? {};
  const required = Array.isArray(def.parameters?.required) ? def.parameters.required : [];
  const valid = Object.fromEntries(required.map((k) => [k, dummy(props[k])]));
  const cases = [];
  if (required.length) {
    const { [required[0]]: _omitted, ...rest } = valid;
    cases.push({ kind: 'missing required', field: required[0], args: rest });
  }
  const typed = Object.entries(props).find(([, s]) => wrongValue(s) !== undefined);
  if (typed) cases.push({ kind: 'wrong type', field: typed[0], args: { ...valid, [typed[0]]: wrongValue(typed[1]) } });
  const enumed = Object.entries(props).find(([, s]) => Array.isArray(s.enum));
  if (enumed) cases.push({ kind: 'unknown enum value', field: enumed[0], args: { ...valid, [enumed[0]]: 'not-a-listed-value' } });
  return cases;
}

for (const variant of ['defineTool', 'raw']) {
  test(`TOOL-06 (${variant} registration): invalid arguments give a tool error naming the field within 5 s`, { skip: runtimeSkip }, async () => {
    const env = await startRuntime({ config: variant === 'raw' ? { defineTool: null } : {} });
    try {
      const failures = [];
      let checked = 0;
      for (const def of env.ctx.tools.definitions().filter((d) => d.name.startsWith('disk_'))) {
        for (const c of invalidCases(def)) {
          checked += 1;
          const t0 = performance.now();
          const result = await env.call(def.name, c.args);
          const ms = performance.now() - t0;
          const message = result.error?.message ?? '';
          if (!result.isError) failures.push(`${def.name} ${c.kind} (${c.field}): succeeded with ${JSON.stringify(result.value).slice(0, 120)}`);
          else if (!message.includes(c.field)) failures.push(`${def.name} ${c.kind} (${c.field}): message does not name the field: ${message}`);
          if (ms > THRESHOLDS.invalidArgsMs) failures.push(`${def.name} ${c.kind}: ${ms.toFixed(0)} ms`);
        }
      }
      assert.ok(checked > 0, 'some tools have parameters to violate');
      assert.deepEqual(failures, []);
    } finally {
      await env.close();
    }
  });
}

test('TOOL-08: mutating tools never declare themselves concurrency-safe', { skip: runtimeSkip }, async () => {
  for (const variant of ['defineTool', 'raw']) {
    const rt = await importDshRuntime();
    const { definitions, close } = captureDefinitions(variant === 'raw' ? null : rt.defineTool);
    try {
      for (const def of definitions.filter((d) => MUTATING_TOOLS.includes(d.name))) {
        if (typeof def.isConcurrencySafe !== 'function') continue;
        assert.notEqual(def.isConcurrencySafe({}), true, `${variant}: ${def.name} claims concurrency safety`);
      }
    } finally {
      await close();
    }
  }
});

test('TOOL-07, TOOL-09, TOOL-10: scans on a 10,000-file workspace settle on abort, keep render small and do not block the event loop', { skip: runtimeSkip, timeout: 600_000 }, async () => {
  const env = await startRuntime();
  try {
    const project = buildScanFixture(path.join(env.root, 'ws'));
    const samples = {
      disk_tree_scan: { path: project },
      disk_duplicate_scan: { path: project, minSizeMb: 0.001 },
      disk_dev_artifacts_scan: { path: path.dirname(project) },
    };
    const failures = [];

    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    const full = {};
    for (const tool of LONG_RUNNING_TOOLS) {
      const t0 = performance.now();
      const result = await env.call(tool, samples[tool]);
      full[tool] = performance.now() - t0;
      if (result.isError) failures.push(`${tool}: sample call failed: ${result.error?.message}`);
      const bytes = Buffer.byteLength(renderedText(result), 'utf8');
      if (bytes > THRESHOLDS.renderBytes) failures.push(`TOOL-09 ${tool}: rendered ${bytes} B (limit ${THRESHOLDS.renderBytes})`);
    }
    delay.disable();
    const maxBlockMs = delay.max / 1e6;
    if (maxBlockMs > THRESHOLDS.blockMs) failures.push(`TOOL-10: event loop blocked up to ${maxBlockMs.toFixed(0)} ms (limit ${THRESHOLDS.blockMs})`);

    const settled = {};
    for (const tool of LONG_RUNNING_TOOLS) {
      const controller = new AbortController();
      const pending = env.call(tool, samples[tool], { signal: controller.signal });
      await new Promise((r) => setTimeout(r, 20));
      const abortedAt = performance.now();
      controller.abort();
      const result = await pending;
      const settleMs = performance.now() - abortedAt;
      // On this fixture the full run may be shorter than 2 s, so also require the settle time to be
      // well below the full run: a tool that ignores exec.signal settles only when its work is done.
      const ignoresSignal = full[tool] >= 200 && settleMs > Math.max(100, full[tool] * 0.5);
      settled[tool] = Math.round(settleMs);
      if (settleMs > THRESHOLDS.abortSettleMs || ignoresSignal) {
        failures.push(`TOOL-07 ${tool}: settled ${settleMs.toFixed(0)} ms after abort (full run ${full[tool].toFixed(0)} ms)`);
      }
      if (!result.isError) failures.push(`TOOL-07 ${tool}: an aborted call reported success`);
    }
    const timings = { fullRunMs: Object.fromEntries(Object.entries(full).map(([k, v]) => [k, Math.round(v)])), settleAfterAbortMs: settled, maxBlockMs: Math.round(maxBlockMs) };
    assert.deepEqual(failures, [], JSON.stringify(timings));
  } finally {
    await env.close();
  }
});

test('TOOL-09: long Windows paths still render under 16 KiB, totals stay complete and omissions come with a hint', async () => {
  const { createDiskToolSpecs } = await import('../lib/tools/definitions.js');
  const longDir = `C:\\Users\\someone\\${'very-long-project-folder-name\\'.repeat(6)}`;
  const file = (g, i) => ({ path: `${longDir}group-${g}\\copy-${i}-${'x'.repeat(40)}.bin`, name: `copy-${i}.bin`, mtimeMs: 1_700_000_000_000 + i });
  const groups = Array.from({ length: 120 }, (_, g) => ({
    hash: 'a'.repeat(64),
    size: 2_000_000,
    wastedBytes: 2_000_000 * 13 - g,
    recommendedKeep: 0,
    files: Array.from({ length: 14 }, (_, i) => file(g, i)),
  }));
  const engine = {
    scanDuplicates: async () => ({ root: longDir, totalGroupCount: 500, duplicateGroups: groups, totalWastedBytes: 13_000_000_000 }),
    scanDirectoryTree: async () => ({
      root: longDir,
      children: Array.from({ length: 80 }, (_, i) => ({ path: `${longDir}child-${i}`, name: `child-${i}`, bytes: 1000 - i })),
      largestFiles: Array.from({ length: 50 }, (_, i) => file(0, i)),
    }),
    scanDevArtifacts: async () => ({
      root: longDir,
      artifacts: Array.from({ length: 150 }, (_, i) => ({ path: `${longDir}p${i}\\node_modules`, projectRoot: `${longDir}p${i}`, kind: 'node_modules', bytes: 1e6 - i })),
    }),
  };
  const specs = Object.fromEntries(createDiskToolSpecs(engine, {}).map((s) => [s.name, s]));
  const failures = [];
  for (const [tool, args] of [
    ['disk_duplicate_scan', { path: longDir }],
    ['disk_tree_scan', { path: longDir }],
    ['disk_dev_artifacts_scan', { path: longDir }],
  ]) {
    const value = await specs[tool].execute(args, {});
    const bytes = Buffer.byteLength(specs[tool].output.render(args, value).map((c) => c.text).join(''), 'utf8');
    if (bytes > THRESHOLDS.renderBytes) failures.push(`${tool}: ${bytes} B`);
    if (typeof value.hint !== 'string') failures.push(`${tool}: items omitted but no hint`);
    if (tool === 'disk_duplicate_scan') {
      assert.equal(value.groupCount, 500, 'groupCount counts every set, not the trimmed list');
      assert.equal(value.groupsOmitted, 500 - value.duplicateGroups.length);
      for (const g of value.duplicateGroups) {
        assert.ok(g.files.length >= 2, 'each group still shows a duplicate pair');
        assert.equal(g.files.length + g.filesOmitted, 14);
      }
    }
  }
  assert.deepEqual(failures, []);
});

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve(body));
      })
      .on('error', reject);
  });
}

function filesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

test('SAFE-06: tool outputs, renders, dashboard snapshot and state files contain no secrets from the environment', { skip: runtimeSkip, timeout: 300_000 }, async () => {
  const canaries = { DEEPSEEK_API_KEY: 'sk-canary-7f3a9c1e5b', DSH_CRITERIA_CANARY_TOKEN: 'canary-token-2d8e4b6f0a' };
  const saved = Object.fromEntries(Object.keys(canaries).map((k) => [k, process.env[k]]));
  Object.assign(process.env, canaries);
  // Real cache catalog: it is the part that reads environment paths.
  const env = await startRuntime({ config: { getCacheTargets: undefined } });
  try {
    const target = path.join(env.root, 'target');
    fs.mkdirSync(target);
    const file = path.join(target, 'a.txt');
    fs.writeFileSync(file, 'canary test');
    const seen = [];
    const record = async (name, args) => {
      const result = await env.call(name, args);
      seen.push(`${name}: ${renderedText(result)} ${JSON.stringify(result.value ?? result.error ?? null)}`);
      return result;
    };
    const dash = await record('disk_dashboard_start');
    for (const name of ['disk_plugin_status', 'disk_overview', 'disk_cache_catalog', 'disk_cache_scan', 'disk_audit', 'disk_plan_list', 'disk_audit_log_list', 'disk_auto_clean_policy_get', 'disk_monitor_status', 'disk_monitor_check']) {
      await record(name);
    }
    await record('disk_tree_scan', { path: target });
    await record('disk_duplicate_scan', { path: target });
    await record('disk_dev_artifacts_scan', { path: target });
    const plan = await record('disk_propose_cleanup_plan', {
      title: 'canary',
      summary: 'canary',
      items: [{ label: 'a', path: file, category: 'custom', risk: 'review', estimatedBytes: 1, reason: 'canary' }],
    });
    await record('disk_plan_get', { planId: plan.value.planId });
    await record('disk_monitor_config_set', { thresholds: [{ drive: 'C:', warnFreePercent: 15 }] });
    if (dash.value?.url) seen.push(`dashboard: ${await getJson(`${dash.value.url}/api/status`)}`);
    for (const f of filesUnder(env.pluginConfig.stateDir)) seen.push(`${f}: ${fs.readFileSync(f, 'utf8')}`);

    const leaks = seen.filter((text) => Object.values(canaries).some((c) => text.includes(c))).map((t) => t.slice(0, 160));
    assert.deepEqual(leaks, []);
  } finally {
    await env.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

function canConnect(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: 1500 });
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => resolve(false));
  });
}

test('SAFE-07: with no host configured, the dashboard listens on loopback only', { skip: runtimeSkip }, async () => {
  const env = await startRuntime({ config: { dashboardHost: undefined } });
  try {
    const dash = await env.call('disk_dashboard_start');
    assert.equal(dash.isError, false, dash.error?.message);
    assert.equal(dash.value.host, '127.0.0.1', 'default host');
    assert.ok(await canConnect('127.0.0.1', dash.value.port), 'reachable on loopback');
    const external = Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => i.address);
    for (const address of external) {
      assert.equal(await canConnect(address, dash.value.port), false, `dashboard reachable on ${address}`);
    }
  } finally {
    await env.close();
  }
});
