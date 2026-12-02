import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

test('DSH bundle manifest, cordis patch, and skill file are valid', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'disk-management-harness-plugin');
  assert.equal(pkg.type, 'module');
  assert.ok(pkg.dsh?.bundle?.patch, 'dsh.bundle.patch must be declared');

  const patchPath = path.resolve(ROOT, pkg.dsh.bundle.patch);
  assert.ok(fs.existsSync(patchPath), 'cordis.patch.yml must exist');
  const patchText = fs.readFileSync(patchPath, 'utf8');
  assert.match(patchText, /disk-management-harness-plugin/);

  const skillPath = path.join(ROOT, 'skills', 'disk-cleanup', 'SKILL.md');
  assert.ok(fs.existsSync(skillPath), 'skills/disk-cleanup/SKILL.md must exist');
  const skillText = fs.readFileSync(skillPath, 'utf8');
  assert.match(skillText, /127\.0\.0\.1:1202/);
});

test('Cordis plugin loads, registers disk_plugin_status, and disposes cleanly', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'lib', 'index.js')).href);
  assert.equal(mod.name, 'disk-management-harness-plugin');
  assert.ok(Array.isArray(mod.inject) && mod.inject.includes('tools'));
  assert.equal(typeof mod.apply, 'function');

  const registered = new Map();
  const cleanups = [];

  const mockCtx = {
    logger: { warn: () => {} },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    tools: {
      register(def) {
        registered.set(def.name, def);
        return () => registered.delete(def.name);
      },
    },
  };

  mod.apply(mockCtx);
  assert.ok(registered.has('disk_plugin_status'), 'disk_plugin_status should be registered');

  const result = await registered.get('disk_plugin_status').execute({});
  assert.equal(result.plugin, 'disk-management-harness-plugin');
  assert.equal(result.phase, 1);
  assert.equal(result.ready, true);
  assert.equal(result.dashboard.url, 'http://127.0.0.1:1202');
  assert.equal(result.safety.readOnlyScaffold, true);

  for (const cleanup of cleanups) cleanup();
  assert.equal(registered.size, 0, 'effect disposal should unregister all tools');
});
