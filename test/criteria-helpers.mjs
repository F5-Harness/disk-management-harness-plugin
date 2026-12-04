/**
 * Shared helpers for the dsh-plugin-eval criteria tests (test/criteria-*.test.mjs).
 * Criterion IDs and default thresholds follow D:\TOOL\dsh-plugin-eval\ASSESSMENT_CRITERIA.md;
 * the thresholds are that tool's starting defaults, not DSH rules.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import plugin from '../lib/index.js';
import { DSH_RUNTIME_DIR, importDshRuntime } from './dsh-runtime.mjs';

export const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PACKAGE = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));

export const THRESHOLDS = Object.freeze({
  loadMs: 500,
  renderBytes: 16 * 1024,
  blockMs: 100,
  abortSettleMs: 2000,
  invalidArgsMs: 5000,
  packedBytes: 5 * 1024 * 1024,
  descriptionMin: 40,
  descriptionMax: 1200,
});

/** Tools that change files, plugin state, policy or open a listener. Everything else is read-only. */
export const MUTATING_TOOLS = Object.freeze([
  'disk_dashboard_start',
  'disk_propose_cleanup_plan',
  'disk_plan_dismiss',
  'disk_plan_execute',
  'disk_auto_clean_safe',
  'disk_auto_clean_policy_set',
  'disk_monitor_config_set',
  'disk_monitor_check',
  'disk_monitor_ack',
]);

/** Tools that walk the file system and can run past 2 s on a real disk (TOOL-07 scope). */
export const LONG_RUNNING_TOOLS = Object.freeze(['disk_tree_scan', 'disk_duplicate_scan', 'disk_dev_artifacts_scan']);

export const runtimeSkip = DSH_RUNTIME_DIR ? false : 'no DSH runtime found (see test/dsh-runtime.mjs)';

const GB = 1024 ** 3;

/** Stubs for measurements that walk the whole machine; tool and pipeline code stay real. */
export const MACHINE_STUBS = Object.freeze({
  getDrives: () => [{ root: 'C:\\', total: 100 * GB, free: 40 * GB, used: 60 * GB }],
  getCacheTargets: () => [],
  scanCacheTargets: async () => [],
  runDiskAudit: async () => ({ areas: [], largestApps: [], plan: { steps: [] }, cached: false }),
});

export function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Start a real DSH tool/skill runtime with the plugin loaded.
 * `config` is merged over isolated defaults (temp state dir, dashboard port 0, recycle mock).
 */
export async function startRuntime({ config = {}, loadPlugin = true } = {}) {
  const rt = await importDshRuntime();
  const root = tempDir('dsh-criteria-');
  const ctx = new rt.Context();
  for (const fork of [
    ctx.plugin(rt.SystemPromptService, { personaPrefix: '' }),
    ctx.plugin(rt.ToolsService),
    ctx.plugin(rt.SkillRegistry),
    ctx.plugin(rt.NativeToolExecutor),
  ]) {
    await fork;
  }
  const pluginConfig = {
    dashboardHost: '127.0.0.1',
    dashboardPort: 0,
    stateDir: path.join(root, 'state'),
    defineTool: rt.defineTool,
    recycleFn: async (paths) => paths.map((p) => ({ path: p, ok: true })),
    ...MACHINE_STUBS,
    ...config,
  };

  let seq = 0;
  const env = {
    rt,
    ctx,
    root,
    pluginConfig,
    fiber: null,
    load: async (extra = {}) => {
      env.fiber = ctx.plugin(plugin, { ...pluginConfig, ...extra });
      await env.fiber;
      return env.fiber;
    },
    diskToolNames: () => ctx.tools.definitions().map((d) => d.name).filter((n) => n.startsWith('disk_')),
    /** One call through `ctx.tools.execute`; resolves to the pipeline's result object. */
    call: async (name, args = {}, { signal } = {}) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `criteria-${++seq}`, name, arguments: JSON.stringify(args) }],
        signal: signal ?? AbortSignal.timeout(120_000),
      });
      return batch.results[0].result;
    },
    close: async () => {
      await ctx.fiber.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  if (loadPlugin) await env.load();
  return env;
}

export function renderedText(result) {
  return (result?.content ?? []).map((c) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c))).join('\n');
}

/**
 * Apply the plugin to a minimal host that only records what it registers, so the raw
 * definitions (with callbacks such as isConcurrencySafe) can be inspected.
 */
export function captureDefinitions(defineTool) {
  const definitions = [];
  const disposers = [];
  const root = tempDir('dsh-criteria-defs-');
  const ctx = {
    tools: {
      register(def) {
        definitions.push(def);
        return () => {};
      },
    },
    skills: undefined,
    logger: { warn() {} },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
  };
  plugin.apply(ctx, { dashboardPort: 0, stateDir: path.join(root, 'state'), defineTool, ...MACHINE_STUBS });
  return {
    definitions,
    close: async () => {
      for (const d of disposers) await d();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * A workspace large enough that the scanners take measurable time: one project with a
 * node_modules tree (dev-artifact scan) and a data tree (duplicate scan, which skips
 * node_modules), each `dirs` x `filesPerDir` files. Every file has the same content, so the
 * duplicate scanner has to hash all data files.
 */
export function buildScanFixture(root, { dirs = 50, filesPerDir = 100, fileBytes = 4096 } = {}) {
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), '{"name":"fixture"}');
  const content = Buffer.alloc(fileBytes, 0x61);
  for (const [top, sub, ext] of [
    ['node_modules', 'lib', 'js'],
    ['data', 'files', 'bin'],
  ]) {
    for (let d = 0; d < dirs; d += 1) {
      const dir = path.join(project, top, `set-${d}`, sub);
      fs.mkdirSync(dir, { recursive: true });
      for (let f = 0; f < filesPerDir; f += 1) fs.writeFileSync(path.join(dir, `file-${f}.${ext}`), content);
    }
  }
  return project;
}

/** Parse "1.2.3-rc.4" into comparable parts; returns null for anything else. */
export function parseSemver(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(version).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}

export function compareSemver(a, b) {
  const x = typeof a === 'string' ? parseSemver(a) : a;
  const y = typeof b === 'string' ? parseSemver(b) : b;
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (x.pre.length === 0 || y.pre.length === 0) return x.pre.length === y.pre.length ? 0 : x.pre.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    if (x.pre[i] === undefined) return -1;
    if (y.pre[i] === undefined) return 1;
    const xn = /^\d+$/.test(x.pre[i]);
    const yn = /^\d+$/.test(y.pre[i]);
    if (xn && yn && +x.pre[i] !== +y.pre[i]) return +x.pre[i] < +y.pre[i] ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    if (x.pre[i] !== y.pre[i]) return x.pre[i] < y.pre[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Whether `version` satisfies a range made of space-separated comparators (`>=`, `>`, `<=`, `<`, `=`)
 * joined by `||`. That covers the ranges this package declares; anything else throws rather than guessing.
 */
export function satisfiesRange(version, range) {
  return String(range)
    .split('||')
    .some((set) =>
      set
        .trim()
        .split(/\s+/)
        .every((comparator) => {
          const m = /^(>=|<=|>|<|=)?(.+)$/.exec(comparator);
          const target = m && parseSemver(m[2]);
          if (!target) throw new Error(`unsupported range comparator "${comparator}" in "${range}"`);
          const c = compareSemver(version, target);
          switch (m[1] ?? '=') {
            case '>=':
              return c >= 0;
            case '>':
              return c > 0;
            case '<=':
              return c <= 0;
            case '<':
              return c < 0;
            default:
              return c === 0;
          }
        }),
    );
}

/** Version of the DSH package that owns the runtime found by test/dsh-runtime.mjs, or null. */
export function installedDshVersion() {
  const candidates = [];
  if (DSH_RUNTIME_DIR) candidates.push(path.resolve(DSH_RUNTIME_DIR, '..', '..', 'package.json'));
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
  for (const pkg of candidates) {
    if (!fs.existsSync(pkg)) continue;
    const json = JSON.parse(fs.readFileSync(pkg, 'utf8'));
    if (json.name === '@deepseek-ai/dsh') return json.version;
  }
  return null;
}
