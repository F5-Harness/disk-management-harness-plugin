import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDiskEngine } from '../lib/engine/index.js';
import { registerDiskTools } from '../lib/tools/index.js';

const EXPECTED_TOOLS = [
  'disk_dashboard_start',
  'disk_overview',
  'disk_cache_catalog',
  'disk_cache_scan',
  'disk_audit',
  'disk_tree_scan',
  'disk_duplicate_scan',
  'disk_dev_artifacts_scan',
  'disk_propose_cleanup_plan',
  'disk_plan_list',
  'disk_plan_get',
  'disk_plan_dismiss',
  'disk_plan_execute',
  'disk_audit_log_list',
  'disk_auto_clean_safe',
  'disk_auto_clean_policy_get',
  'disk_auto_clean_policy_set',
  'disk_monitor_status',
  'disk_monitor_config_set',
  'disk_monitor_check',
  'disk_monitor_ack',
];

function createMockCtx() {
  const tools = new Map();
  return {
    tools,
    ctx: {
      tools: {
        register(def) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
    },
  };
}

test('registerDiskTools supports DSH defineTool contract and validates explicit object additionalProperties', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-definetool-'));
  try {
    const engine = createDiskEngine({
      stateDir: path.join(root, 'state'),
      getDrives: () => [{ root: 'C:\\', total: 1000, free: 500, used: 500 }],
    });
    const { tools, ctx } = createMockCtx();
    const seenDefineTool = [];

    const mockDefineTool = (spec) => {
      seenDefineTool.push(spec);
      assert.equal(typeof spec.name, 'string');
      assert.equal(typeof spec.description, 'string');
      assert.equal(typeof spec.parameters, 'object');
      assert.equal(typeof spec.output?.schema, 'object');
      assert.equal(typeof spec.output?.render, 'function');
      assert.equal(typeof spec.execute, 'function');

      // Validate DSH rule: explicit object nodes must declare additionalProperties
      const checkNode = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'object') {
          assert.ok(
            typeof node.additionalProperties === 'boolean',
            `${spec.name} explicit object node must declare additionalProperties`,
          );
        }
        if (node.properties) {
          for (const child of Object.values(node.properties)) checkNode(child);
        }
        if (node.items) checkNode(node.items);
      };
      for (const param of Object.values(spec.parameters)) checkNode(param);
      checkNode(spec.output.schema);

      return { ...spec, __definedByDsh: true };
    };

    const dispose = registerDiskTools(ctx, { engine, defineTool: mockDefineTool });
    assert.equal(seenDefineTool.length, EXPECTED_TOOLS.length);
    for (const name of EXPECTED_TOOLS) {
      assert.ok(tools.has(name), `Missing tool ${name}`);
      assert.equal(tools.get(name).__definedByDsh, true);
    }

    dispose();
    assert.equal(tools.size, 0);
    engine.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('registerDiskTools invokes ensureDashboard once on first workflow tool and handles port_conflict safely', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dashboard-hook-'));
  try {
    const engine = createDiskEngine({
      stateDir: path.join(root, 'state'),
      getDrives: () => [{ root: 'C:\\', total: 1000, free: 400, used: 600 }],
      getCacheTargets: () => [],
      scanCacheTargets: async () => [],
    });
    const { tools, ctx } = createMockCtx();
    const calls = [];

    const dispose = registerDiskTools(ctx, {
      engine,
      defineTool: null,
      ensureDashboard: async ({ toolName }) => {
        calls.push(toolName);
        if (toolName === 'disk_dashboard_start') {
          return {
            status: 'port_conflict',
            host: '127.0.0.1',
            port: 1202,
            url: null,
            error: 'Port 1202 is already in use by another process',
          };
        }
        return {
          status: 'started',
          host: '127.0.0.1',
          port: 1202,
          url: 'http://127.0.0.1:1202',
        };
      },
    });

    // Not invoked at registration time
    assert.equal(calls.length, 0);

    // Non-workflow tool does not trigger ensureDashboard
    const policyRes = await tools.get('disk_auto_clean_policy_get').execute({});
    assert.equal(policyRes.allowAgentAutoClean, false);
    assert.equal(calls.length, 0);

    // First workflow tool triggers ensureDashboard once
    const ov = await tools.get('disk_overview').execute({});
    assert.equal(ov.dashboard?.status, 'started');
    assert.equal(ov.drives.length, 1);
    assert.deepEqual(calls, ['disk_overview']);

    // Second workflow tool does NOT re-trigger ensureDashboard
    await tools.get('disk_cache_scan').execute({});
    assert.deepEqual(calls, ['disk_overview']);

    // Explicit disk_dashboard_start invokes hook and returns non-fatal port_conflict
    const dash = await tools.get('disk_dashboard_start').execute({ reason: 'user check' });
    assert.equal(dash.status, 'port_conflict');
    assert.equal(dash.url, null);
    assert.deepEqual(calls, ['disk_overview', 'disk_dashboard_start']);

    dispose();
    engine.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Full tool workflow: read tools, plan CRUD/execute with approval gate, audit, policy, monitor', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tools-e2e-'));
  const stateDir = path.join(root, 'state');
  const fixtureDir = path.join(root, 'fixtures');
  const fakeLocal = path.join(root, 'LocalAppData');
  const npmCache = path.join(fakeLocal, 'npm-cache');
  fs.mkdirSync(fixtureDir, { recursive: true });
  fs.mkdirSync(npmCache, { recursive: true });

  const dupA = path.join(fixtureDir, 'dup-a.bin');
  const dupB = path.join(fixtureDir, 'dup-b.bin');
  const buf = Buffer.alloc(16 * 1024, 0x55);
  fs.writeFileSync(dupA, buf);
  fs.writeFileSync(dupB, buf);
  fs.writeFileSync(path.join(npmCache, 'tarball.tgz'), Buffer.alloc(2048, 0x33));

  const removed = [];
  const fakeEnv = {
    LOCALAPPDATA: fakeLocal,
    APPDATA: path.join(root, 'Roaming'),
    USERPROFILE: path.join(root, 'User'),
    TEMP: path.join(root, 'Temp'),
    TMP: path.join(root, 'Temp'),
    SystemDrive: 'Z:',
    SystemRoot: path.join(root, 'FakeWindows'),
  };

  let approvalAllowed = false;
  const engine = createDiskEngine({
    stateDir,
    env: fakeEnv,
    recycleFn: async (targets) => {
      for (const t of targets) {
        removed.push(t);
        fs.rmSync(t, { recursive: true, force: true });
      }
      return targets.map((t) => ({ path: t, ok: true }));
    },
    getDrives: () => [{ root: 'C:\\', total: 100 * 1024 ** 3, free: 6 * 1024 ** 3, used: 94 * 1024 ** 3 }],
  });

  const { tools, ctx } = createMockCtx();
  const dispose = registerDiskTools(ctx, {
    engine,
    defineTool: null,
    confirmExecution: async () => approvalAllowed,
  });

  try {
    // Read-only raw JSON Schema check
    const treeTool = tools.get('disk_tree_scan');
    assert.equal(treeTool.parameters.type, 'object');
    assert.deepEqual(treeTool.parameters.required, ['path']);
    assert.equal(treeTool.parameters.additionalProperties, false);

    // Invalid scan path returns structured error
    const badScan = await treeTool.execute({ path: path.join(root, 'does-not-exist') });
    assert.equal(badScan.ok, false);
    assert.equal(badScan.code, 'INVALID_SCAN_PATH');

    const treeRes = await treeTool.execute({ path: fixtureDir });
    assert.equal(treeRes.totalFiles, 2);

    const dupRes = await tools.get('disk_duplicate_scan').execute({ path: fixtureDir, minSizeMb: 0.01 });
    assert.equal(dupRes.groupCount, 1);

    const catRes = await tools.get('disk_cache_catalog').execute({ risk: 'safe' });
    assert.ok(catRes.targets.every((t) => t.risk === 'safe'));

    const scanRes = await tools.get('disk_cache_scan').execute({ ids: ['npm-cache'] });
    assert.equal(scanRes.totalReclaimableBytes, 2048);

    const auditRes = await tools.get('disk_audit').execute({ force: true });
    assert.ok(Array.isArray(auditRes.areas));
    assert.ok(Array.isArray(auditRes.planSteps));

    // Plan lifecycle: propose -> list -> get -> dismiss
    const propDismiss = await tools.get('disk_propose_cleanup_plan').execute({
      title: 'Dismissable plan',
      summary: 'Will be dismissed',
      items: [
        {
          label: 'dup-a.bin',
          path: dupA,
          category: 'duplicate',
          risk: 'review',
          estimatedBytes: buf.length,
          reason: 'Duplicate copy',
        },
      ],
    });
    assert.equal(propDismiss.status, 'pending');

    const dismissed = await tools.get('disk_plan_dismiss').execute({
      planId: propDismiss.planId,
      reason: 'User cancelled',
    });
    assert.equal(dismissed.status, 'dismissed');

    // Plan propose -> execute gated by approval
    const propExec = await tools.get('disk_propose_cleanup_plan').execute({
      title: 'Execute plan',
      summary: 'Remove duplicate copy',
      items: [
        {
          label: 'dup-b.bin',
          path: dupB,
          category: 'duplicate',
          risk: 'review',
          estimatedBytes: buf.length,
          reason: 'Duplicate copy',
        },
      ],
    });

    const fetched = await tools.get('disk_plan_get').execute({ planId: propExec.planId });
    const itemId = fetched.plan.items[0].id;

    // Denied approval returns structured error and keeps file untouched
    approvalAllowed = false;
    const denied = await tools.get('disk_plan_execute').execute({ planId: propExec.planId, itemIds: [itemId] });
    assert.equal(denied.ok, false);
    assert.equal(fs.existsSync(dupB), true);

    // Granted approval executes and logs audit
    approvalAllowed = true;
    const executed = await tools.get('disk_plan_execute').execute({ planId: propExec.planId, itemIds: [itemId] });
    assert.equal(executed.status, 'executed');
    assert.equal(executed.itemsMoved, 1);
    assert.equal(executed.bytesReclaimed, buf.length);
    assert.equal(fs.existsSync(dupB), false);

    const pendingList = await tools.get('disk_plan_list').execute({ status: 'executed' });
    assert.equal(pendingList.plans.length, 1);

    // Auto-clean policy & safe execution
    const blockedAc = await tools.get('disk_auto_clean_safe').execute({ targetIds: ['npm-cache'] });
    assert.equal(blockedAc.executed, false);

    const updatedPolicy = await tools.get('disk_auto_clean_policy_set').execute({ allowAgentAutoClean: true });
    assert.equal(updatedPolicy.allowAgentAutoClean, true);

    const cleanRes = await tools.get('disk_auto_clean_safe').execute({ targetIds: ['npm-cache'] });
    assert.equal(cleanRes.executed, true);
    assert.deepEqual(cleanRes.targetsCleaned, ['npm-cache']);
    assert.equal(cleanRes.bytesReclaimed, 2048);

    const auditLogs = await tools.get('disk_audit_log_list').execute({ limit: 10, offset: 0 });
    assert.equal(auditLogs.total, 2);

    // Monitor config, check, ack
    const monCfg = await tools.get('disk_monitor_config_set').execute({
      enabled: false,
      intervalMinutes: 15,
      thresholds: [{ drive: 'C:\\', warnFreePercent: 20, criticalFreePercent: 10, minFreeGb: 15, enabled: true }],
    });
    assert.equal(monCfg.intervalMinutes, 15);

    const monCheck = await tools.get('disk_monitor_check').execute({});
    assert.equal(monCheck.newAlerts.length, 1);

    const monStatus = await tools.get('disk_monitor_status').execute({});
    assert.equal(monStatus.activeAlerts.length, 1);

    const monAck = await tools.get('disk_monitor_ack').execute({ all: true });
    assert.equal(monAck.acknowledgedCount, 1);
    assert.equal(monAck.remainingActiveCount, 0);
  } finally {
    dispose();
    engine.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
