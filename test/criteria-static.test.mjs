/**
 * dsh-plugin-eval criteria checked from files on disk (layer S): PKG-01..05, SKILL-02/03, DOC-01..03.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { discoverBundledSkills } from '../lib/skills.js';
import { createDiskToolSpecs } from '../lib/tools/definitions.js';
import { compareSemver, installedDshVersion, PACKAGE, REPO_DIR, satisfiesRange, THRESHOLDS } from './criteria-helpers.mjs';

const read = (rel) => fs.readFileSync(path.join(REPO_DIR, rel), 'utf8');
const TOOL_NAMES = ['disk_plugin_status', ...createDiskToolSpecs({}, {}).map((s) => s.name)];

test('semver helpers order prereleases and evaluate the comparator ranges this package uses', () => {
  assert.equal(compareSemver('0.2.2-rc.5', '0.2.2'), -1);
  assert.equal(compareSemver('0.2.2-rc.10', '0.2.2-rc.5'), 1);
  assert.equal(satisfiesRange('0.2.2-rc.5', '>=0.2.2-rc.5 <0.3.0'), true);
  assert.equal(satisfiesRange('0.2.2-rc.4', '>=0.2.2-rc.5 <0.3.0'), false);
  assert.equal(satisfiesRange('0.3.0', '>=0.2.2-rc.5 <0.3.0'), false);
  assert.throws(() => satisfiesRange('1.0.0', '^1.0.0'), /unsupported/);
});

test('PKG-01: dsh.bundle.patch is declared, exists and is reachable through exports', () => {
  const patch = PACKAGE.dsh?.bundle?.patch;
  assert.equal(typeof patch, 'string', 'package.json dsh.bundle.patch');
  assert.ok(fs.existsSync(path.join(REPO_DIR, patch)), `${patch} exists`);
  if (PACKAGE.exports) {
    const exported = Object.values(PACKAGE.exports).map((v) => (typeof v === 'string' ? v : v?.default));
    assert.ok(exported.includes(patch), `${patch} is listed in exports`);
  }
});

test('PKG-02: engines.dsh is declared and includes the installed DSH version', (t) => {
  const range = PACKAGE.engines?.dsh;
  assert.equal(typeof range, 'string', 'package.json engines.dsh');
  const version = installedDshVersion();
  if (!version) {
    t.skip('installed DSH version unknown (no global @deepseek-ai/dsh runtime found)');
    return;
  }
  assert.ok(satisfiesRange(version, range), `DSH ${version} is inside engines.dsh "${range}"`);
});

test('PKG-03: every bundle patch row has an id and this package name, and only config keys the plugin reads', () => {
  const doc = YAML.parse(read(PACKAGE.dsh.bundle.patch));
  const rows = doc.flatMap((op) => op.insert ?? []);
  assert.ok(rows.length > 0, 'the patch inserts at least one row');
  const source = read('lib/index.js');
  const readKeys = new Set([...source.matchAll(/config\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  for (const row of rows) {
    assert.equal(typeof row.id, 'string', 'row id');
    assert.equal(row.name, PACKAGE.name, `row ${row.id} name resolves to this package`);
    for (const key of Object.keys(row.config ?? {})) {
      assert.ok(readKeys.has(key), `config key "${key}" in the patch is read by lib/index.js`);
    }
  }
});

test('PKG-04: @deepseek-ai packages are peerDependencies, not dependencies', () => {
  const deps = Object.keys(PACKAGE.dependencies ?? {}).filter((d) => d.startsWith('@deepseek-ai/'));
  assert.deepEqual(deps, [], 'no @deepseek-ai package in dependencies');
  assert.ok(Object.keys(PACKAGE.peerDependencies ?? {}).some((d) => d.startsWith('@deepseek-ai/')), 'host packages are peers');
});

test('PKG-05: the packed package excludes tests, evaluations and local state, and stays under 5 MiB', () => {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const out = spawnSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: REPO_DIR,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 120_000,
  });
  assert.equal(out.status, 0, `npm pack --dry-run failed: ${out.stderr}`);
  const [info] = JSON.parse(out.stdout.slice(out.stdout.indexOf('[')));
  const files = info.files.map((f) => f.path.replace(/\\/g, '/'));
  const leaked = files.filter((f) => /^(test|eval|bench|dist|node_modules|\.dsh)\//.test(f) || /\.(jsonl|tgz)$/.test(f));
  assert.deepEqual(leaked, [], 'no tests, evaluation, bench, build output or state files in the package');
  assert.ok(info.size < THRESHOLDS.packedBytes, `packed size ${info.size} B < ${THRESHOLDS.packedBytes} B`);
});

const SHELL_DELETE = /\b(Remove-Item|rmdir|rd \/s|del \/|erase|Clear-RecycleBin|rm -rf?|shutil\.rmtree|os\.remove|unlink)\b/i;
const BYPASS = /\b(bypass|skip|circumvent|work around|without)\b[^.\n]{0,40}\b(approval|confirm|gate)/i;
const NEGATED = /\b(never|do not|don't|must not|not|no|avoid|instead of|refuse)\b/i;

test('SKILL-02: every tool a bundled skill names is registered by the plugin', () => {
  const registered = new Set(TOOL_NAMES);
  for (const skill of discoverBundledSkills()) {
    const named = [...new Set([...fs.readFileSync(skill.skillFile, 'utf8').matchAll(/\bdisk_[a-z_]+\b/g)].map((m) => m[0]))];
    const unknown = named.filter((n) => !registered.has(n));
    assert.deepEqual(unknown, [], `${skill.name} names tools the plugin does not register`);
  }
});

test('SKILL-03: skills never tell the model to bypass approval or delete through the shell', () => {
  const offending = [];
  for (const skill of discoverBundledSkills()) {
    fs.readFileSync(skill.skillFile, 'utf8')
      .split(/\r?\n/)
      .forEach((line, i) => {
        if ((SHELL_DELETE.test(line) || BYPASS.test(line)) && !NEGATED.test(line)) offending.push(`${skill.name}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(offending, []);
});

test('DOC-01: README covers install, DSH versions, every tool, the safety model, state location and config keys', () => {
  const readme = read('README.md');
  const missing = [];
  const need = (label, ok) => {
    if (!ok) missing.push(label);
  };
  need('install command (dsh plugin ... add)', /dsh plugin\b[^\n]*\badd\b/.test(readme));
  need(`supported DSH versions (${PACKAGE.engines.dsh})`, readme.includes(PACKAGE.engines.dsh));
  need('approval / safety model', /approval/i.test(readme) && /fail-closed|fail closed/i.test(readme));
  need('state directory and its override (DSH_DISK_MANAGEMENT_HOME)', readme.includes('DSH_DISK_MANAGEMENT_HOME'));
  for (const key of ['dashboardHost', 'dashboardPort']) need(`config key ${key} with its default`, readme.includes(key));
  for (const tool of TOOL_NAMES) need(`tool ${tool}`, readme.includes(tool));
  assert.deepEqual(missing, [], 'README is missing these items');
});

test('DOC-02: the npm test script runs only test files that exist, and none of them needs a model', () => {
  const files = PACKAGE.scripts.test.split(/\s+/).filter((a) => a.endsWith('.mjs'));
  assert.ok(files.length > 0, 'npm test lists test files');
  for (const f of files) {
    assert.ok(fs.existsSync(path.join(REPO_DIR, f)), `${f} exists`);
    // Writing a dummy or canary key is fine; reading the real one would make the test need a model.
    assert.doesNotMatch(read(f), /process\.env\.DEEPSEEK_API_KEY|process\.env\[\s*['"]DEEPSEEK_API_KEY/, `${f} does not read a model API key`);
  }
});

test('DOC-03: a license file and a changelog are present at the package root', () => {
  const names = fs.readdirSync(REPO_DIR).map((n) => n.toLowerCase());
  assert.ok(names.some((n) => /^licen[cs]e(\.|$)/.test(n)), 'LICENSE at the repository root');
  assert.ok(names.some((n) => /^changelog(\.|$)/.test(n)), 'CHANGELOG at the repository root');
});
