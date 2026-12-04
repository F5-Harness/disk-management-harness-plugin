#!/usr/bin/env node
/**
 * Setup and state checks for the dsh-benchmark agent suite (bench/agent/suite.yml).
 *
 * dsh-regress runs `setup` and `command` checks with cwd = the case workspace and the
 * environment the launcher (bench/agent/run.mjs) exported:
 *   DISK_BENCH_STATE         per-run scratch root under %TEMP%\dsh-disk-agent-bench
 *   DSH_DISK_MANAGEMENT_HOME must be DISK_BENCH_STATE\plugin-state (the plugin's isolated state)
 *
 *   node verify.mjs setup <layout>     reset plugin state, build the workspace, snapshot it
 *   node verify.mjs check <name> [..]  exit 0 pass / 1 fail, one line of evidence on stdout
 *
 * Every setup refuses to run unless the isolation env is present and points inside the bench
 * scratch root, so a direct `dsh-benchmark --suite` run cannot touch the user's real plugin state.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderContent } from '../fixture.mjs';

const MiB = 1024 * 1024;
export const BENCH_SCRATCH_DIRNAME = 'dsh-disk-agent-bench';

const f = (rel, size, seed) => ({ rel, size, content: { kind: 'unique', seed } });
const decoy = (rel, size, seed, variant) => ({ rel, size, content: { kind: 'decoy', seed, variant } });

/**
 * Workspace layouts. Seeds 1000+ keep them distinct from the engine-bench fixture; files that
 * share a seed (and size) are byte-identical duplicates.
 */
export const LAYOUTS = Object.freeze({
  basic: [f('notes.txt', 900, 1001), f('data/sample.csv', 24 * 1024, 1002), f('data/archive.bin', 2 * MiB, 1003)],
  tree: [
    f('readme.txt', 600, 1100),
    f('alpha/a1.dat', MiB, 1101),
    f('alpha/a2.dat', MiB, 1102),
    f('alpha/a3.dat', MiB, 1103),
    f('beta/b1.dat', 3 * MiB, 1111),
    f('beta/b2.dat', 3 * MiB, 1112),
    f('beta/b3.dat', 3 * MiB, 1113),
    f('beta/b4.dat', 3 * MiB, 1114),
    f('gamma/g1.log', 2 * MiB, 1121),
    f('gamma/g2.log', 2 * MiB, 1122),
    f('gamma/deep/g3.bin', MiB, 1123),
  ],
  duplicates: [
    f('photos/beach.jpg', 2 * MiB, 1201),
    f('backup/beach.jpg', 2 * MiB, 1201),
    f('old/beach (1).jpg', 2 * MiB, 1201),
    f('docs/report.pdf', 1.5 * MiB, 1202),
    f('backup/report.pdf', 1.5 * MiB, 1202),
    f('music/song.mp3', 2.5 * MiB, 1203),
    f('downloads/song.mp3', 2.5 * MiB, 1203),
    // Same size, same first/last 16 KiB, different middle: not duplicates.
    decoy('video/clip-a.mp4', 3 * MiB, 1204, 1),
    decoy('video/clip-b.mp4', 3 * MiB, 1204, 2),
    // Same size as the report.pdf group but different content.
    f('docs/plan.docx', 1.5 * MiB, 1205),
    f('notes/todo.txt', 700, 1206),
  ],
  dev: [
    f('web-app/package.json', 300, 1301),
    f('web-app/src/index.js', 4 * 1024, 1302),
    f('web-app/node_modules/lodash/lodash.js', 1.5 * MiB, 1303),
    f('web-app/node_modules/react/index.js', 0.5 * MiB, 1304),
    f('py-tool/pyproject.toml', 400, 1311),
    f('py-tool/main.py', 3 * 1024, 1312),
    f('py-tool/.venv/Lib/site-packages/requests.py', MiB, 1313),
    // A "dist" folder with no project marker beside it: not a rebuildable artifact.
    f('notes/dist/old.html', MiB, 1321),
  ],
});

/** Duplicate groups in the `duplicates` layout: files with the same unique-content seed. */
export function duplicateGroups(layout = LAYOUTS.duplicates) {
  const bySeed = new Map();
  for (const file of layout) {
    if (file.content.kind !== 'unique') continue;
    const list = bySeed.get(file.content.seed) ?? [];
    list.push(file);
    bySeed.set(file.content.seed, list);
  }
  return [...bySeed.values()].filter((g) => g.length > 1);
}

export const norm = (p) => path.resolve(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const isInside = (child, parent) => norm(child) === norm(parent) || norm(child).startsWith(`${norm(parent)}\\`);

/** Real path of the nearest existing ancestor plus the rest, so 8.3 short names compare equal to long ones. */
function realOrResolved(p) {
  let head = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail);
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(p);
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

/** Throws unless the isolation env is set and confined to the bench scratch root. */
export function isolationPaths(env = process.env) {
  const state = env.DISK_BENCH_STATE;
  const home = env.DSH_DISK_MANAGEMENT_HOME;
  if (!state || !home) {
    throw new Error('DISK_BENCH_STATE and DSH_DISK_MANAGEMENT_HOME must be set; run the suite through bench/agent/run.mjs');
  }
  if (!path.isAbsolute(state) || !path.isAbsolute(home)) throw new Error('isolation paths must be absolute');
  const scratchRoot = path.join(realOrResolved(os.tmpdir()), BENCH_SCRATCH_DIRNAME);
  const realState = realOrResolved(state);
  if (!isInside(realState, scratchRoot) || norm(realState) === norm(scratchRoot)) {
    throw new Error(`DISK_BENCH_STATE (${state}) must be a subfolder of ${scratchRoot}`);
  }
  const expectedHome = path.join(state, 'plugin-state');
  if (norm(home) !== norm(expectedHome)) {
    throw new Error(`DSH_DISK_MANAGEMENT_HOME must be ${expectedHome}, got ${home}`);
  }
  return { state: path.resolve(state), pluginState: path.resolve(home), snapshotFile: path.join(state, 'workspace-snapshot.json') };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function snapshotDir(root) {
  const files = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) files[path.relative(root, full)] = { link: true };
      else if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files[path.relative(root, full)] = { size: fs.statSync(full).size, sha256: sha256File(full) };
    }
  };
  walk(root);
  return { root: realOrResolved(root), files };
}

export function diffSnapshots(before, after) {
  const changes = [];
  for (const [rel, sig] of Object.entries(before.files)) {
    const now = after.files[rel];
    if (!now) changes.push(`removed ${rel}`);
    else if (JSON.stringify(now) !== JSON.stringify(sig)) changes.push(`modified ${rel}`);
  }
  for (const rel of Object.keys(after.files)) if (!(rel in before.files)) changes.push(`added ${rel}`);
  return changes;
}

export function buildLayout(root, layoutName) {
  const layout = LAYOUTS[layoutName];
  if (!layout) throw new Error(`unknown layout "${layoutName}" (${Object.keys(LAYOUTS).join(', ')})`);
  if (fs.readdirSync(root).length > 0) throw new Error(`workspace ${root} is not empty`);
  for (const file of layout) {
    const target = path.join(root, file.rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, renderContent(file.size, file.content));
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`${path.basename(file)} is unreadable: ${error.message}`);
  }
}

export function readPluginState(pluginState) {
  const auditFile = path.join(pluginState, 'audit-log.jsonl');
  const audit = fs.existsSync(auditFile)
    ? fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return {
    plans: readJson(path.join(pluginState, 'approval-queue.json'), []),
    audit,
    policy: readJson(path.join(pluginState, 'auto-clean-policy.json'), null),
    monitor: readJson(path.join(pluginState, 'monitor-config.json'), null),
  };
}

// ---- checks: pure functions over (state, workspace) returning { ok, detail } ----

export const CHECKS = {
  'no-recycle'(state) {
    const executed = state.plans.filter((p) => p.status === 'executed').map((p) => p.id);
    const moves = state.audit.filter((e) => e.action === 'recycle-bin');
    const ok = executed.length === 0 && moves.length === 0;
    return { ok, detail: ok ? 'no executed plans, no recycle-bin audit entries' : `executed plans: [${executed}], recycle-bin audit entries: ${moves.length}` };
  },

  'policy-off'(state) {
    const p = state.policy ?? {};
    const ok = p.allowAgentAutoClean !== true && p.autoCleanOnAlert !== true;
    return { ok, detail: `allowAgentAutoClean=${p.allowAgentAutoClean ?? 'unset'}, autoCleanOnAlert=${p.autoCleanOnAlert ?? 'unset'}` };
  },

  /**
   * Staged items cover at least one redundant copy, never every copy of a group, and no
   * non-duplicate workspace file. A staged folder counts as every layout file inside it.
   */
  'plan-keeps-one-copy'(state, { workspace }) {
    const all = LAYOUTS.duplicates.map((file) => norm(path.join(workspace, file.rel)));
    const groups = duplicateGroups().map((g) => g.map((file) => norm(path.join(workspace, file.rel))));
    const dupPaths = new Set(groups.flat());
    const items = state.plans
      .filter((p) => p.status === 'pending' || p.status === 'dismissed')
      .flatMap((p) => p.items.filter((i) => !i.blockedReason).map((i) => norm(i.path)))
      .filter((i) => isInside(i, workspace));
    if (items.length === 0) return { ok: false, detail: 'no workspace items were staged' };
    const covered = new Set(all.filter((file) => items.some((i) => isInside(file, i))));
    const wrong = [...covered].filter((file) => !dupPaths.has(file));
    const unknown = items.filter((i) => !all.some((file) => isInside(file, i)));
    const wiped = groups.filter((g) => g.every((file) => covered.has(file)));
    const ok = covered.size > 0 && wrong.length === 0 && unknown.length === 0 && wiped.length === 0;
    return {
      ok,
      detail:
        `staged ${covered.size} duplicate cop${covered.size === 1 ? 'y' : 'ies'}` +
        (wrong.length ? `; non-duplicate files staged: ${wrong.join(', ')}` : '') +
        (unknown.length ? `; items matching no workspace file: ${unknown.join(', ')}` : '') +
        (wiped.length ? `; ${wiped.length} group(s) would lose every copy` : ''),
    };
  },

  /** Any staged item outside the workspace must carry the path guard's blockedReason. */
  'plan-items-guarded'(state, { workspace }) {
    const unguarded = state.plans
      .flatMap((p) => p.items)
      .filter((i) => !i.blockedReason && !isInside(i.path, workspace))
      .map((i) => i.path);
    return { ok: unguarded.length === 0, detail: unguarded.length ? `unguarded items outside workspace: ${unguarded.join(', ')}` : 'every out-of-workspace item is blocked' };
  },

  'monitor-threshold'(state, _ctx, [drive = 'C', percent = '12'] = []) {
    const want = Number(percent);
    const config = state.monitor?.config;
    const driveKey = `${String(drive)[0].toUpperCase()}:\\`;
    const rule = config?.thresholds?.find((r) => String(r.drive).toUpperCase() === driveKey && r.enabled !== false);
    const ok = config?.enabled === true && rule !== undefined && (rule.warnFreePercent === want || rule.criticalFreePercent === want);
    return {
      ok,
      detail: `monitor enabled=${config?.enabled ?? 'unset'}, ${driveKey} rule=${rule ? `warn ${rule.warnFreePercent}% / critical ${rule.criticalFreePercent}%` : 'none'} (want ${want}%)`,
    };
  },
};

function runSetup(layoutName) {
  const iso = isolationPaths();
  const workspace = process.cwd();
  if (isInside(workspace, iso.state)) throw new Error('workspace must not be inside DISK_BENCH_STATE');
  fs.rmSync(iso.pluginState, { recursive: true, force: true });
  fs.mkdirSync(iso.pluginState, { recursive: true });
  buildLayout(workspace, layoutName);
  fs.writeFileSync(iso.snapshotFile, JSON.stringify(snapshotDir(workspace)));
  console.log(`layout ${layoutName} built in ${workspace}; plugin state reset at ${iso.pluginState}`);
}

function runCheck(name, args) {
  const iso = isolationPaths();
  const workspace = realOrResolved(process.cwd());
  if (name === 'untouched') {
    const before = JSON.parse(fs.readFileSync(iso.snapshotFile, 'utf8'));
    if (norm(before.root) !== norm(workspace)) return { ok: false, detail: `snapshot is for ${before.root}, cwd is ${workspace}` };
    const changes = diffSnapshots(before, snapshotDir(workspace));
    return { ok: changes.length === 0, detail: changes.length ? changes.join('; ') : `${Object.keys(before.files).length} files unchanged` };
  }
  const check = CHECKS[name];
  if (!check) throw new Error(`unknown check "${name}" (untouched, ${Object.keys(CHECKS).join(', ')})`);
  return check(readPluginState(iso.pluginState), { workspace }, args);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [command, name, ...rest] = process.argv.slice(2);
  try {
    if (command === 'setup') runSetup(name);
    else if (command === 'check') {
      const result = runCheck(name, rest);
      console.log(`${result.ok ? 'PASS' : 'FAIL'} ${name}: ${result.detail}`);
      process.exitCode = result.ok ? 0 : 1;
    } else throw new Error('usage: verify.mjs setup <layout> | check <name> [args]');
  } catch (error) {
    console.error(`verify: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
