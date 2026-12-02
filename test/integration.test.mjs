import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import plugin from '../lib/index.js';

const EXPECTED_SKILLS = [
  'cleanup-approval-audit',
  'disk-cleanup',
  'disk-monitoring',
  'disk-triage',
  'duplicate-dev-review',
  'safe-cache-cleanup',
];

const DSH_COMPAT_NODE_MODULES = path.join(os.tmpdir(), 'dsh-compat-test', 'node_modules', '@deepseek-ai');

function createHarnessHostMock(approvalHandler) {
  const tools = new Map();
  const skillProviders = new Map();
  const cleanups = [];

  const ctx = {
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    get(name) {
      if (name === 'approval' && approvalHandler) {
        return { request: approvalHandler };
      }
      return undefined;
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    skills: {
      registerProvider(create) {
        const provider = create({ signal: new AbortController().signal, invalidate: () => {} });
        skillProviders.set(provider.name, provider);
        return () => skillProviders.delete(provider.name);
      },
    },
  };

  return {
    ctx,
    tools,
    skillProviders,
    async dispose() {
      for (const cleanup of [...cleanups].reverse()) {
        await cleanup();
      }
    },
  };
}

test('Full plugin integration: lazy dashboard, DriveInfo snapshot, live updates, DSH approval gate, and disposal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-int-'));
  const stateDir = path.join(root, 'state');
  const workDir = path.join(root, 'work');
  const fakeLocal = path.join(root, 'LocalAppData');
  const npmCache = path.join(fakeLocal, 'npm-cache');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(npmCache, { recursive: true });

  const fixtureFile = path.join(workDir, 'large-temp.bin');
  fs.writeFileSync(fixtureFile, Buffer.alloc(4096, 0x2a));
  fs.writeFileSync(path.join(npmCache, 'pkg.tgz'), Buffer.alloc(1024, 0x1b));

  const recycled = [];
  let approvalOutcome = 'rejected';
  const host = createHarnessHostMock(async () => approvalOutcome);

  const mockDrives = [
    {
      root: 'C:\\',
      total: 500 * 1024 ** 3,
      free: 25 * 1024 ** 3,
      used: 475 * 1024 ** 3,
    },
  ];

  const fakeEnv = {
    LOCALAPPDATA: fakeLocal,
    APPDATA: path.join(root, 'Roaming'),
    USERPROFILE: path.join(root, 'User'),
    TEMP: path.join(root, 'Temp'),
    TMP: path.join(root, 'Temp'),
    SystemDrive: 'Z:',
    SystemRoot: path.join(root, 'FakeWindows'),
  };

  let dashboardUrl = null;
  try {
    plugin.apply(host.ctx, {
      dashboardHost: '127.0.0.1',
      dashboardPort: 0,
      stateDir,
      env: fakeEnv,
      getDrives: () => mockDrives,
      recycleFn: async (targets) => {
        for (const t of targets) {
          recycled.push(t);
          fs.rmSync(t, { recursive: true, force: true });
        }
        return targets.map((t) => ({ path: t, ok: true }));
      },
    });

    assert.equal(host.tools.size, 22);
    assert.equal(host.skillProviders.size, 1);

    // Status tool does NOT start the dashboard server
    const statusBefore = await host.tools.get('disk_plugin_status').execute({});
    assert.equal(statusBefore.dashboard.status, 'stopped');
    assert.equal(statusBefore.dashboard.activeUrl, null);
    assert.equal(statusBefore.safety.autoCleanDefaultOff, true);

    // First workflow tool lazily starts loopback server and returns real DriveInfo
    const overview = await host.tools.get('disk_overview').execute({});
    assert.equal(overview.dashboard.status, 'started');
    assert.ok(overview.dashboard.url.startsWith('http://127.0.0.1:'));
    dashboardUrl = overview.dashboard.url;
    assert.deepEqual(overview.drives, mockDrives);

    // Same-process reuse via disk_dashboard_start
    const reused = await host.tools.get('disk_dashboard_start').execute({ reason: 'verify reuse' });
    assert.equal(reused.status, 'reused');
    assert.equal(reused.url, dashboardUrl);

    // Propose plan -> snapshot shows pending plan
    const proposed = await host.tools.get('disk_propose_cleanup_plan').execute({
      title: 'Clean disposable fixture',
      summary: 'Integration test cleanup',
      items: [
        {
          label: 'large-temp.bin',
          path: fixtureFile,
          category: 'custom',
          risk: 'review',
          estimatedBytes: 4096,
          reason: 'Disposable fixture',
        },
      ],
    });
    assert.equal(proposed.status, 'pending');

    const planDetail = await host.tools.get('disk_plan_get').execute({ planId: proposed.planId });
    const itemId = planDetail.plan.items[0].id;

    // Denied by human approval gate -> file remains untouched
    approvalOutcome = 'rejected';
    const denied = await host.tools
      .get('disk_plan_execute')
      .execute({ planId: proposed.planId, itemIds: [itemId] }, { agent: { id: 'a1' }, callId: 'c1' });
    assert.equal(denied.ok, false);
    assert.equal(fs.existsSync(fixtureFile), true);

    // Approved -> moved via injected recycleFn and recorded in audit log
    approvalOutcome = 'allowed-once';
    const executed = await host.tools
      .get('disk_plan_execute')
      .execute({ planId: proposed.planId, itemIds: [itemId] }, { agent: { id: 'a1' }, callId: 'c2' });
    assert.equal(executed.status, 'executed');
    assert.equal(executed.itemsMoved, 1);
    assert.equal(executed.bytesReclaimed, 4096);
    assert.equal(fs.existsSync(fixtureFile), false);
    assert.deepEqual(recycled, [path.resolve(fixtureFile)]);

    // Monitor threshold & check -> snapshot reflects active alert
    await host.tools.get('disk_monitor_config_set').execute({
      enabled: false,
      thresholds: [{ drive: 'C:\\', warnFreePercent: 15, criticalFreePercent: 8, minFreeGb: 50, enabled: true }],
    });
    const monCheck = await host.tools.get('disk_monitor_check').execute({});
    assert.equal(monCheck.newAlerts.length, 1);

    // Verify live HTTP dashboard /api/status snapshot & events
    const res = await fetch(`${dashboardUrl}/api/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.snapshot.drives, mockDrives);
    assert.equal(body.snapshot.plans.executedCount, 1);
    assert.equal(body.snapshot.plans.pendingCount, 0);
    assert.equal(body.snapshot.alerts.activeCount, 1);
    assert.equal(body.snapshot.audit.total, 1);
    assert.equal(body.snapshot.autoCleanPolicy.allowAgentAutoClean, false);
    assert.ok(body.events.length >= 4, 'events should record overview, plan, cleanup, and monitor updates');

    // Dispose closes HTTP server and unregisters tools & skills
    await host.dispose();
    assert.equal(host.tools.size, 0);
    assert.equal(host.skillProviders.size, 0);
    await assert.rejects(() => fetch(`${dashboardUrl}/api/status`));
  } finally {
    await host.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Foreign port conflict is nonfatal and reported through plugin disk_dashboard_start', async () => {
  const foreign = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('foreign-service');
  });
  await new Promise((resolve) => foreign.listen(0, '127.0.0.1', resolve));
  const occupiedPort = foreign.address().port;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-conflict-'));
  const host = createHarnessHostMock();

  try {
    plugin.apply(host.ctx, {
      dashboardHost: '127.0.0.1',
      dashboardPort: occupiedPort,
      stateDir: path.join(root, 'state'),
      getDrives: () => [{ root: 'C:\\', total: 100, free: 50, used: 50 }],
    });

    const ov = await host.tools.get('disk_overview').execute({});
    assert.equal(ov.dashboard.status, 'port_conflict');
    assert.equal(ov.dashboard.port, occupiedPort);
    assert.equal(ov.dashboard.url, null);
    assert.equal(ov.drives.length, 1);

    const foreignRes = await fetch(`http://127.0.0.1:${occupiedPort}/`);
    assert.equal(await foreignRes.text(), 'foreign-service');
  } finally {
    await host.dispose();
    await new Promise((resolve) => foreign.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const hasDshRuntime =
  fs.existsSync(path.join(DSH_COMPAT_NODE_MODULES, 'cordis', 'package.json')) &&
  fs.existsSync(path.join(DSH_COMPAT_NODE_MODULES, 'dsh-tools', 'package.json')) &&
  fs.existsSync(path.join(DSH_COMPAT_NODE_MODULES, 'dsh-skill', 'package.json')) &&
  fs.existsSync(path.join(DSH_COMPAT_NODE_MODULES, 'dsh-system-prompt', 'package.json'));

test(
  'Real @deepseek-ai/dsh@0.2.2-rc.5 Cordis runtime registers all 22 tools, 6 bundled skills, and unloads cleanly',
  { skip: !hasDshRuntime },
  async () => {
    const [{ Context }, { default: SystemPromptService }, { default: ToolsService, defineTool }, { default: SkillRegistry }] =
      await Promise.all([
        import(pathToFileURL(path.join(DSH_COMPAT_NODE_MODULES, 'cordis', 'lib', 'index.js')).href),
        import(pathToFileURL(path.join(DSH_COMPAT_NODE_MODULES, 'dsh-system-prompt', 'lib', 'index.js')).href),
        import(pathToFileURL(path.join(DSH_COMPAT_NODE_MODULES, 'dsh-tools', 'lib', 'index.js')).href),
        import(pathToFileURL(path.join(DSH_COMPAT_NODE_MODULES, 'dsh-skill', 'lib', 'index.js')).href),
      ]);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-real-cordis-'));
    const ctx = new Context();

    try {
      const sysFork = ctx.plugin(SystemPromptService, { personaPrefix: '' });
      const toolsFork = ctx.plugin(ToolsService);
      const skillsFork = ctx.plugin(SkillRegistry);

      const pluginFork = ctx.plugin(plugin, {
        dashboardHost: '127.0.0.1',
        dashboardPort: 0,
        stateDir: path.join(root, 'state'),
        defineTool,
        getDrives: () => [{ root: 'C:\\', total: 2000, free: 1000, used: 1000 }],
      });

      await sysFork;
      await toolsFork;
      await skillsFork;
      await pluginFork;

      // Verify all 22 tools pass real DSH ToolsService.register & schema projection
      const defs = ctx.tools.definitions();
      assert.equal(defs.length, 22);
      const schemas = ctx.tools.schemas();
      assert.equal(schemas.length, 22);
      assert.ok(ctx.tools.get('disk_plugin_status'));
      assert.ok(ctx.tools.get('disk_plan_execute'));

      // Verify all 6 bundled skills register on real DSH SkillRegistry and load cleanly
      const skillSummaries = await ctx.skills.list();
      assert.deepEqual(
        skillSummaries.map((s) => s.name),
        EXPECTED_SKILLS,
      );
      for (const s of skillSummaries) {
        assert.equal(s.source, 'bundled');
        assert.equal(s.provider, 'disk-management-harness-plugin');
        const loaded = await ctx.skills.get(s.name);
        assert.ok(loaded && loaded.content.length > 0, `Skill ${s.name} body should load`);
      }

      // Lazy start through real registered tool
      const ov = await ctx.tools.get('disk_overview').execute({});
      assert.equal(ov.dashboard.status, 'started');
      const dashUrl = ov.dashboard.url;
      const statusRes = await fetch(`${dashUrl}/api/status`);
      assert.equal(statusRes.status, 200);

      // HMR / unload disposal tears down tools, skills, and dashboard HTTP server
      await pluginFork.dispose();
      assert.equal(ctx.tools.definitions().length, 0);
      assert.equal((await ctx.skills.list()).length, 0);
      await assert.rejects(() => fetch(`${dashUrl}/api/status`));
    } finally {
      await ctx.fiber.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test('Monitor boot resume & alert-triggered safe-only auto-clean parity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-monitor-parity-'));
  const stateDir = path.join(root, 'state');
  const fakeLocal = path.join(root, 'LocalAppData');
  const npmCache = path.join(fakeLocal, 'npm-cache');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(npmCache, { recursive: true });
  fs.writeFileSync(path.join(npmCache, 'pkg.tgz'), Buffer.alloc(1024, 0x44));

  // Persist enabled monitor config before plugin boot
  fs.writeFileSync(
    path.join(stateDir, 'monitor-config.json'),
    JSON.stringify({
      config: {
        enabled: true,
        intervalMinutes: 30,
        thresholds: [{ drive: 'C:\\', warnFreePercent: 15, criticalFreePercent: 8, minFreeGb: 50, enabled: true }],
      },
      lastCheckedAt: null,
      alerts: [],
    }),
  );

  const fakeEnv = {
    LOCALAPPDATA: fakeLocal,
    APPDATA: path.join(root, 'Roaming'),
    USERPROFILE: path.join(root, 'User'),
    TEMP: path.join(root, 'Temp'),
    TMP: path.join(root, 'Temp'),
    SystemDrive: 'C:',
    SystemRoot: path.join(root, 'FakeWindows'),
  };

  const recycled = [];
  const host = createHarnessHostMock(async () => 'allowed-once');

  try {
    plugin.apply(host.ctx, {
      dashboardHost: '127.0.0.1',
      dashboardPort: 0,
      stateDir,
      env: fakeEnv,
      getDrives: () => [{ root: 'C:\\', total: 100 * 1024 ** 3, free: 5 * 1024 ** 3, used: 95 * 1024 ** 3 }],
      scanCacheTargets: async () => [
        { id: 'npm-cache', risk: 'safe', bytes: 1024, paths: [npmCache], minAgeDays: 0 },
      ],
      recycleFn: async (targets) => {
        for (const t of targets) {
          recycled.push(t);
          fs.rmSync(t, { recursive: true, force: true });
        }
        return targets.map((t) => ({ path: t, ok: true }));
      },
    });

    // Persisted enabled monitor should have resumed and raised an alert,
    // while default-OFF autoCleanOnAlert must NOT trigger cleanup.
    const monStatus = await host.tools.get('disk_monitor_status').execute({});
    assert.equal(monStatus.enabled, true);
    assert.equal(monStatus.activeAlerts.length, 1);
    assert.equal(recycled.length, 0);
    assert.equal(fs.existsSync(path.join(npmCache, 'pkg.tgz')), true);

    // Acknowledge alert, enable autoCleanOnAlert with human approval, and check again
    await host.tools.get('disk_monitor_ack').execute({ all: true });
    const policyRes = await host.tools
      .get('disk_auto_clean_policy_set')
      .execute({ autoCleanOnAlert: true }, { agent: { id: 'a1' }, callId: 'c-pol' });
    assert.equal(policyRes.autoCleanOnAlert, true);

    const checkRes = await host.tools.get('disk_monitor_check').execute({});
    assert.equal(checkRes.newAlerts.length, 1);

    // Allow async scheduler auto-clean to settle
    const deadline = Date.now() + 1500;
    while (recycled.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(fs.existsSync(path.join(npmCache, 'pkg.tgz')), false);
    assert.equal(recycled.length, 1);
  } finally {
    await host.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
