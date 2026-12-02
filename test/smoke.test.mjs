import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

test('DSH bundle manifest uses engines.dsh, exports cordis.patch.yml, and injects tools + skills', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'disk-management-harness-plugin');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.private, true);
  assert.equal(pkg.license, undefined, 'repo license should remain unset until decided');
  assert.match(pkg.engines?.dsh ?? '', />=0\.2\.2-rc\.5/);
  assert.equal(pkg.dsh?.compatibility, undefined, 'dsh.compatibility is not the documented DSH gate');
  assert.ok(pkg.dsh?.bundle?.patch, 'dsh.bundle.patch must be declared');
  assert.equal(pkg.exports?.['./cordis.patch.yml'], './cordis.patch.yml');

  const patchPath = path.resolve(ROOT, pkg.dsh.bundle.patch);
  assert.ok(fs.existsSync(patchPath), 'cordis.patch.yml must exist');
  const patchText = fs.readFileSync(patchPath, 'utf8');
  assert.match(patchText, /disk-management-harness-plugin/);
  assert.match(patchText, /inject:\s*\[[^\]]*\btools\b[^\]]*\bskills\b/);

  const skillPath = path.join(ROOT, 'skills', 'disk-cleanup', 'SKILL.md');
  assert.ok(fs.existsSync(skillPath), 'skills/disk-cleanup/SKILL.md must exist');
  const skillText = fs.readFileSync(skillPath, 'utf8');
  assert.match(skillText, /127\.0\.0\.1:1202/);
});

test('Architecture contract covers full tool set, default-OFF auto-clean, and same-process dashboard reuse', () => {
  const arch = fs.readFileSync(path.join(ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
  for (const toolName of [
    'disk_cache_catalog',
    'disk_plan_list',
    'disk_plan_get',
    'disk_plan_dismiss',
    'disk_plan_execute',
    'disk_audit_log_list',
    'disk_auto_clean_policy_get',
    'disk_auto_clean_policy_set',
    'disk_monitor_config_set',
    'disk_monitor_check',
    'disk_monitor_ack',
  ]) {
    assert.ok(arch.includes(toolName), `ARCHITECTURE.md must document ${toolName}`);
  }
  assert.match(arch, /allowAgentAutoClean:\s*false/);
  assert.match(arch, /autoCleanOnAlert:\s*false/);
  assert.match(arch, /Same-Process Reuse Only/i);
  assert.match(arch, /port_conflict/);
});

test('Cordis plugin loads, registers all 22 tools + bundled skills, and disposes cleanly', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'lib', 'index.js')).href);
  assert.equal(mod.name, 'disk-management-harness-plugin');
  assert.deepEqual(mod.inject, ['tools', 'skills']);
  assert.equal(typeof mod.apply, 'function');

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-smoke-'));
  const registeredTools = new Map();
  const registeredProviders = new Map();
  const cleanups = [];

  const mockCtx = {
    logger: { warn: () => {} },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    tools: {
      register(def) {
        registeredTools.set(def.name, def);
        return () => registeredTools.delete(def.name);
      },
    },
    skills: {
      registerProvider(create) {
        const provider = create({ signal: new AbortController().signal, invalidate: () => {} });
        registeredProviders.set(provider.name, provider);
        return () => registeredProviders.delete(provider.name);
      },
    },
  };

  try {
    mod.apply(mockCtx, {
      stateDir: path.join(tempRoot, 'state'),
      dashboardPort: 0,
      getDrives: () => [{ root: 'C:\\', total: 1000, free: 400, used: 600 }],
    });

    assert.equal(registeredTools.size, 22, 'should register disk_plugin_status + 21 engine tools');
    assert.ok(registeredTools.has('disk_plugin_status'), 'disk_plugin_status should be registered');
    assert.ok(registeredProviders.has('disk-management-harness-plugin'), 'skill provider should be registered');

    const statusDef = registeredTools.get('disk_plugin_status');
    assert.ok(statusDef.output?.schema, 'disk_plugin_status must declare output.schema');
    assert.equal(typeof statusDef.output?.render, 'function', 'disk_plugin_status must declare output.render');

    const result = await statusDef.execute({});
    assert.equal(result.plugin, 'disk-management-harness-plugin');
    assert.equal(result.phase, 2);
    assert.equal(result.ready, true);
    assert.equal(result.toolCount, 22);
    assert.equal(result.skills.length, 6);
    assert.equal(result.dashboard.status, 'stopped');
    assert.equal(result.dashboard.lifecycle, 'runtime-on-first-workflow-tool');
    assert.equal(result.safety.readOnlyScaffold, false);
    assert.equal(result.safety.autoCleanDefaultOff, true);
    assert.equal(result.safety.humanApprovalRequired, true);

    for (const cleanup of cleanups) await cleanup();
    assert.equal(registeredTools.size, 0, 'effect disposal should unregister all tools');
    assert.equal(registeredProviders.size, 0, 'effect disposal should unregister skill provider');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
