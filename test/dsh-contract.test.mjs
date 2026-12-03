import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import plugin from '../lib/index.js';
import { DSH_RUNTIME_DIR, importDshRuntime } from './dsh-runtime.mjs';

const GB = 1024 ** 3;

function listenOnFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/**
 * Every tool goes through the real DSH `ctx.tools.execute` pipeline, which validates
 * declared output schemas and the lossless-JSON boundary. Calling `definition.execute`
 * directly (as the mock-host tests do) skips both checks.
 */
test(
  'Every tool output passes the real DSH tool pipeline (schema + lossless JSON), including dashboard port conflict',
  { skip: DSH_RUNTIME_DIR ? false : 'no DSH runtime found (see test/dsh-runtime.mjs)' },
  async () => {
    const { Context, SystemPromptService, ToolsService, defineTool, SkillRegistry, NativeToolExecutor } =
      await importDshRuntime();

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-contract-'));
    const target = path.join(root, 'target');
    fs.mkdirSync(target);
    const fileA = path.join(target, 'a.txt');
    fs.writeFileSync(fileA, 'contract');
    const foreign = await listenOnFreePort();
    const ctx = new Context();
    const recycled = [];

    try {
      const forks = [
        ctx.plugin(SystemPromptService, { personaPrefix: '' }),
        ctx.plugin(ToolsService),
        ctx.plugin(SkillRegistry),
        ctx.plugin(NativeToolExecutor),
        ctx.plugin(plugin, {
          dashboardHost: '127.0.0.1',
          dashboardPort: foreign.address().port,
          stateDir: path.join(root, 'state'),
          defineTool,
          confirmExecution: async () => true,
          recycleFn: async (paths) => {
            recycled.push(...paths);
            return paths.map((p) => ({ path: p, ok: true }));
          },
          getDrives: () => [{ root: 'C:\\', total: 100 * GB, free: 4 * GB, used: 96 * GB }],
          // The real catalog scan and audit walk the whole machine; their output shapes are
          // what matters here, so keep the tool layer real and stub only the measurement.
          getCacheTargets: () => [],
          scanCacheTargets: async () => [],
          runDiskAudit: async () => ({ areas: [], largestApps: [], plan: { steps: [] }, cached: false }),
        }),
      ];
      for (const fork of forks) await fork;

      let seq = 0;
      const call = async (name, args = {}) => {
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: `contract-${++seq}`, name, arguments: JSON.stringify(args) }],
          signal: AbortSignal.timeout(60_000),
        });
        const { result } = batch.results[0];
        assert.notEqual(
          result.error?.info?.code,
          'INVALID_TOOL_OUTPUT',
          `${name} produced output DSH rejects: ${result.error?.message}`,
        );
        assert.equal(result.isError, false, `${name} failed: ${result.error?.message}`);
        return result.value;
      };

      const called = new Set();
      const run = async (name, args) => {
        called.add(name);
        return call(name, args);
      };

      await run('disk_plugin_status');
      const dash = await run('disk_dashboard_start');
      assert.equal(dash.status, 'port_conflict');
      assert.equal(dash.url, null);

      await run('disk_overview');
      await run('disk_cache_catalog');
      await run('disk_cache_scan');
      await run('disk_audit');
      await run('disk_tree_scan', { path: target });
      await run('disk_duplicate_scan', { path: target });
      await run('disk_dev_artifacts_scan', { path: root });

      const item = { label: 'a', path: fileA, category: 'custom', risk: 'review', estimatedBytes: 1, reason: 'contract' };
      const planA = await run('disk_propose_cleanup_plan', {
        title: 'contract',
        summary: 'contract plan',
        items: [item, { ...item, label: 'sys', path: path.join('C:\\', 'Windows', 'System32') }],
      });
      assert.equal(planA.blockedCount, 1);
      const planB = await run('disk_propose_cleanup_plan', { title: 'dismiss me', summary: 's', items: [item] });

      await run('disk_plan_list');
      const detail = await run('disk_plan_get', { planId: planA.planId });
      assert.equal(detail.plan.items.length, 2);
      assert.ok(detail.plan.items.some((i) => typeof i.blockedReason === 'string'));

      await run('disk_plan_dismiss', { planId: planB.planId });
      const executed = await run('disk_plan_execute', { planId: planA.planId });
      assert.equal(executed.status, 'executed');
      assert.deepEqual(recycled, [fileA]);

      await run('disk_audit_log_list');
      await run('disk_auto_clean_safe');
      await run('disk_auto_clean_policy_get');
      await run('disk_auto_clean_policy_set', { cooldownMinutes: 10 });
      await run('disk_monitor_status');
      await run('disk_monitor_config_set', { thresholds: [{ drive: 'C:', warnFreePercent: 15 }] });
      const check = await run('disk_monitor_check');
      assert.equal(check.newAlerts.length, 1, 'a "C:" rule must match the "C:\\" drive root');
      await run('disk_monitor_ack', { all: true });

      const registered = ctx.tools.definitions().map((d) => d.name);
      assert.deepEqual([...called].sort(), [...registered].sort(), 'every registered tool is exercised');
    } finally {
      await ctx.fiber.dispose();
      await new Promise((resolve) => foreign.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
