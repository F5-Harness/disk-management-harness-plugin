/**
 * dsh-plugin-eval lifecycle criteria in a real DSH runtime (layer C): LIFE-01, LIFE-02, LIFE-03, LIFE-05,
 * plus SKILL-01 (bundled skills register with unique names and say when to use them).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { REPO_DIR, runtimeSkip, startRuntime, THRESHOLDS } from './criteria-helpers.mjs';

const resources = () => process.getActiveResourcesInfo();
const countOf = (list, type) => list.filter((r) => r === type).length;

function portAccepts(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => resolve(false));
  });
}

test('LIFE-01: importing the plugin module opens no sockets, timers, watchers or child processes', () => {
  const entry = pathToFileURL(path.join(REPO_DIR, 'lib', 'index.js')).href;
  // stdout/stderr are touched first: Node creates their pipe handles lazily on first access.
  const script = `
    process.stdout; process.stderr;
    const before = process.getActiveResourcesInfo();
    const t0 = performance.now();
    await import(${JSON.stringify(entry)});
    const importMs = performance.now() - t0;
    await new Promise((r) => setImmediate(r));
    const after = process.getActiveResourcesInfo();
    const extra = [...after];
    for (const r of before) { const i = extra.indexOf(r); if (i !== -1) extra.splice(i, 1); }
    console.log(JSON.stringify({ extra, importMs }));
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(out.status, 0, out.stderr);
  const { extra } = JSON.parse(out.stdout.trim().split(/\r?\n/).pop());
  assert.deepEqual(extra, [], 'resources still active after import');
});

test('LIFE-02: unload releases tools, skills and the dashboard; load-unload-load gives the same tools', { skip: runtimeSkip }, async () => {
  const env = await startRuntime({ loadPlugin: false });
  try {
    const baseline = resources();
    await env.load();
    const firstTools = env.diskToolNames().sort();
    assert.equal(firstTools.length, 22, 'all tools registered');
    assert.equal(new Set(firstTools).size, firstTools.length, 'no duplicate tool names');
    const skillsLoaded = (await env.ctx.skills.list()).filter((s) => s.provider === 'disk-management-harness-plugin').length;
    assert.ok(skillsLoaded > 0, 'bundled skills visible after load');

    const dash = await env.call('disk_dashboard_start');
    assert.equal(dash.isError, false, dash.error?.message);
    const port = dash.value.port;
    assert.ok(await portAccepts(port), 'dashboard listening before unload');

    await env.fiber.dispose();
    assert.deepEqual(env.diskToolNames(), [], 'no disk_* tools after unload');
    const skillsAfter = (await env.ctx.skills.list()).filter((s) => s.provider === 'disk-management-harness-plugin').length;
    assert.equal(skillsAfter, 0, 'no bundled skills after unload');
    assert.equal(await portAccepts(port), false, 'dashboard port released after unload');
    await new Promise((r) => setTimeout(r, 50));
    const leaked = resources();
    for (const type of ['TCPServerWrap', 'TCPSocketWrap', 'FSEventWrap', 'ProcessWrap', 'Timeout']) {
      assert.ok(countOf(leaked, type) <= countOf(baseline, type), `${type} handles after unload: ${countOf(leaked, type)} > baseline ${countOf(baseline, type)}`);
    }

    await env.load();
    const secondTools = env.diskToolNames().sort();
    assert.deepEqual(secondTools, firstTools, 'reload registers the same tool set');
    const again = await env.call('disk_dashboard_start');
    assert.equal(again.isError, false, again.error?.message);
  } finally {
    await env.close();
  }
});

test('LIFE-03: the dashboard and other listeners start on first use, not at load', { skip: runtimeSkip }, async () => {
  const env = await startRuntime({ loadPlugin: false });
  try {
    const before = resources();
    await env.load();
    await new Promise((r) => setImmediate(r));
    const after = resources();
    for (const type of ['TCPServerWrap', 'Timeout', 'FSEventWrap', 'ProcessWrap']) {
      assert.equal(countOf(after, type), countOf(before, type), `${type} handles created by loading the plugin`);
    }
    const status = await env.call('disk_plugin_status');
    assert.equal(status.value.dashboard.activeUrl, null, 'dashboard not running after load');
    const overview = await env.call('disk_overview');
    assert.equal(overview.isError, false);
    assert.ok(['started', 'running'].includes(overview.value.dashboard?.status), `first workflow tool starts the dashboard (status ${overview.value.dashboard?.status})`);
    assert.ok(await portAccepts(overview.value.dashboard.port), 'dashboard accepts connections after first use');
  } finally {
    await env.close();
  }
});

test('LIFE-05: loading the plugin into a running DSH context takes under 500 ms', { skip: runtimeSkip }, async () => {
  const env = await startRuntime({ loadPlugin: false });
  try {
    const t0 = performance.now();
    await env.load();
    const ms = performance.now() - t0;
    assert.ok(ms < THRESHOLDS.loadMs, `load took ${ms.toFixed(0)} ms (limit ${THRESHOLDS.loadMs})`);
  } finally {
    await env.close();
  }
});

test('SKILL-01: bundled skills register without error, with unique names and a description that says when to use them', { skip: runtimeSkip }, async () => {
  const env = await startRuntime();
  try {
    const skills = (await env.ctx.skills.list()).filter((s) => s.provider === 'disk-management-harness-plugin');
    assert.ok(skills.length > 0, 'skills registered');
    const names = skills.map((s) => s.name);
    assert.equal(new Set(names).size, names.length, 'unique skill names');
    for (const s of skills) {
      const loaded = await env.ctx.skills.get(s.name);
      assert.ok(loaded?.content, `${s.name} loads with content`);
    }
    const noWhen = skills.filter((s) => !s.whenToUse && !/\b(use (it |this )?when|when (you|the user|a|an))\b/i.test(s.description)).map((s) => s.name);
    assert.deepEqual(noWhen, [], 'skills whose description does not say when to use them');
  } finally {
    await env.close();
  }
});
