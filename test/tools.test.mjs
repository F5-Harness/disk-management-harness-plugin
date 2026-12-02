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
    confirmPolicyEnable: async () => true,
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

test('buildToolRegistration includes mandatory DSH output schema/render even without defineTool, and disk_plan_execute fails closed without approval', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-approval-gate-'));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const targetFile = path.join(workDir, 'sample.log');
  fs.writeFileSync(targetFile, 'temp data');

  const removed = [];
  const engine = createDiskEngine({
    stateDir: path.join(root, 'state'),
    recycleFn: async (targets) => {
      for (const t of targets) {
        removed.push(t);
        fs.rmSync(t, { recursive: true, force: true });
      }
      return targets.map((t) => ({ path: t, ok: true }));
    },
  });

  const tools = new Map();
  let approvalOutcome = 'unavailable';
  const approvalCalls = [];
  let includeApprovalService = false;

  const ctx = {
    get(serviceName) {
      if (serviceName === 'approval' && includeApprovalService) {
        return {
          async request(req) {
            approvalCalls.push(req);
            return approvalOutcome;
          },
        };
      }
      return undefined;
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
  };

  // No confirmExecution passed -> must use fail-closed DSH ctx.approval gate
  const dispose = registerDiskTools(ctx, { engine, defineTool: null });

  try {
    for (const def of tools.values()) {
      assert.ok(def.output && typeof def.output.schema === 'object', `${def.name} missing output.schema`);
      assert.equal(typeof def.output.render, 'function', `${def.name} missing output.render`);
    }

    const proposed = await tools.get('disk_propose_cleanup_plan').execute({
      title: 'Gate test',
      summary: 'Test fail-closed approval',
      items: [
        {
          label: 'sample.log',
          path: targetFile,
          category: 'custom',
          risk: 'review',
          estimatedBytes: 9,
          reason: 'Test item',
        },
      ],
    });
    const plan = (await tools.get('disk_plan_get').execute({ planId: proposed.planId })).plan;
    const itemId = plan.items[0].id;

    // 1. Missing ctx.approval -> rejected
    const noService = await tools.get('disk_plan_execute').execute({ planId: plan.id, itemIds: [itemId] }, {});
    assert.equal(noService.ok, false);
    assert.equal(noService.code, 'PLAN_EXECUTE_FAILED');
    assert.match(noService.error, /approval/i);
    assert.equal(fs.existsSync(targetFile), true);

    // 2. ctx.approval present but missing exec.agent -> rejected
    includeApprovalService = true;
    const noAgent = await tools.get('disk_plan_execute').execute({ planId: plan.id, itemIds: [itemId] }, {});
    assert.equal(noAgent.ok, false);
    assert.equal(fs.existsSync(targetFile), true);

    // 3. ctx.approval returns 'rejected' -> rejected
    approvalOutcome = 'rejected';
    const fakeAgent = { id: 'agent-1', session: { id: 'session-1' } };
    const rejected = await tools
      .get('disk_plan_execute')
      .execute({ planId: plan.id, itemIds: [itemId] }, { agent: fakeAgent, callId: 'call-1' });
    assert.equal(rejected.ok, false);
    assert.equal(approvalCalls.length, 1);
    assert.equal(approvalCalls[0].toolName, 'disk_plan_execute');
    assert.equal(fs.existsSync(targetFile), true);

    // 4. Direct queue.executePlan without confirmExecution -> rejected
    await assert.rejects(() => engine.queue.executePlan(plan.id, [itemId]), /Human approval/i);
    assert.equal(fs.existsSync(targetFile), true);

    // 5. ctx.approval returns 'allowed-once' -> executes and logs audit
    approvalOutcome = 'allowed-once';
    const allowed = await tools
      .get('disk_plan_execute')
      .execute({ planId: plan.id, itemIds: [itemId] }, { agent: fakeAgent, callId: 'call-2' });
    assert.equal(allowed.status, 'executed');
    assert.equal(allowed.itemsMoved, 1);
    assert.equal(fs.existsSync(targetFile), false);
    assert.deepEqual(removed, [path.resolve(targetFile)]);

    // 6. disk_auto_clean_policy_set: unapproved enable fails, approved enable succeeds, disable succeeds without approval
    includeApprovalService = false;
    const enableNoSvc = await tools
      .get('disk_auto_clean_policy_set')
      .execute({ allowAgentAutoClean: true }, { agent: fakeAgent, callId: 'call-3' });
    assert.equal(enableNoSvc.ok, false);
    assert.equal(enableNoSvc.code, 'POLICY_APPROVAL_REQUIRED');
    assert.equal((await tools.get('disk_auto_clean_policy_get').execute({})).allowAgentAutoClean, false);

    includeApprovalService = true;
    const enableNoAgent = await tools.get('disk_auto_clean_policy_set').execute({ autoCleanOnAlert: true }, {});
    assert.equal(enableNoAgent.ok, false);
    assert.equal(enableNoAgent.code, 'POLICY_APPROVAL_REQUIRED');

    approvalOutcome = 'rejected';
    const enableRejected = await tools
      .get('disk_auto_clean_policy_set')
      .execute({ allowAgentAutoClean: true }, { agent: fakeAgent, callId: 'call-4' });
    assert.equal(enableRejected.ok, false);
    assert.equal(enableRejected.code, 'POLICY_APPROVAL_REQUIRED');
    assert.equal((await tools.get('disk_auto_clean_policy_get').execute({})).allowAgentAutoClean, false);

    approvalOutcome = 'allowed-once';
    const enableApproved = await tools
      .get('disk_auto_clean_policy_set')
      .execute({ allowAgentAutoClean: true, autoCleanOnAlert: true }, { agent: fakeAgent, callId: 'call-5' });
    assert.equal(enableApproved.allowAgentAutoClean, true);
    assert.equal(enableApproved.autoCleanOnAlert, true);

    // Disabling succeeds without approval service or agent
    includeApprovalService = false;
    const disabledWithoutApproval = await tools
      .get('disk_auto_clean_policy_set')
      .execute({ allowAgentAutoClean: false, autoCleanOnAlert: false }, {});
    assert.equal(disabledWithoutApproval.allowAgentAutoClean, false);
    assert.equal(disabledWithoutApproval.autoCleanOnAlert, false);

    // 7. Approval prompt includes all item paths (no 5-item truncation), exact count, bytes, and plan ID
    const manyItems = Array.from({ length: 7 }, (_, i) => {
      const p = path.join(workDir, `item-${i}.tmp`);
      fs.writeFileSync(p, `payload-${i}`);
      return {
        label: `item-${i}.tmp`,
        path: p,
        category: 'custom',
        risk: 'review',
        estimatedBytes: 100 + i,
        reason: 'Multi-item prompt check',
      };
    });
    const manyProposed = await tools.get('disk_propose_cleanup_plan').execute({
      title: 'Seven-item plan',
      summary: 'Verify full path list in approval prompt',
      items: manyItems,
    });
    const manyPlan = (await tools.get('disk_plan_get').execute({ planId: manyProposed.planId })).plan;
    const manyIds = manyPlan.items.map((it) => it.id);
    const expectedTotalBytes = manyItems.reduce((s, it) => s + it.estimatedBytes, 0);

    includeApprovalService = true;
    approvalOutcome = 'rejected';
    const beforeCalls = approvalCalls.length;
    await tools
      .get('disk_plan_execute')
      .execute({ planId: manyPlan.id, itemIds: manyIds }, { agent: fakeAgent, callId: 'call-many' });
    assert.equal(approvalCalls.length, beforeCalls + 1);
    const promptReq = approvalCalls[approvalCalls.length - 1];
    assert.match(promptReq.reason, new RegExp(`7 item\\(s\\) \\(${expectedTotalBytes} bytes\\)`));
    assert.ok(promptReq.reason.includes(manyPlan.id));
    assert.ok(promptReq.displayReason?.en?.includes(manyPlan.id));
    for (const it of manyItems) {
      assert.ok(promptReq.reason.includes(it.path), `reason missing ${it.path}`);
      assert.ok(promptReq.displayReason.en.includes(it.path), `displayReason.en missing ${it.path}`);
    }
  } finally {
    dispose();
    engine.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
