import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ApprovalQueueStore,
  createDiskEngine,
  DiskMonitorScheduler,
  moveToRecycleBin,
  PLUGIN_ROOT,
  resolveStateDir,
  SafeAutoCleaner,
  scanDevArtifacts,
  scanDirectoryTree,
  scanDuplicates,
  validateCleanupPath,
} from '../lib/engine/index.js';
import { resolveTargets, scan as scanCatalog } from '../lib/engine/cleaner-core/catalog.js';

function createMockRecycle(removedLog) {
  return async (targets) => {
    const out = [];
    for (const t of targets) {
      removedLog.push(t);
      fs.rmSync(t, { recursive: true, force: true });
      out.push({ path: t, ok: true });
    }
    return out;
  };
}

test('resolveStateDir uses DSH_DISK_MANAGEMENT_HOME override and Path Guard has no process.cwd() dependence', () => {
  const customHome = path.join(os.tmpdir(), 'dsh-disk-mgmt-state-test');
  assert.equal(resolveStateDir({ env: { DSH_DISK_MANAGEMENT_HOME: customHome } }), path.resolve(customHome));

  // Protect critical OS roots, UNC/device paths, home root, plugin root, and state dir
  assert.equal(validateCleanupPath('C:\\').allowed, false);
  assert.equal(validateCleanupPath('C:\\Windows').allowed, false);
  assert.equal(validateCleanupPath('C:\\Windows\\System32').allowed, false);
  assert.equal(validateCleanupPath('C:\\Program Files\\SomeApp').allowed, false);
  assert.equal(validateCleanupPath('C:\\$Recycle.Bin').allowed, false);
  assert.equal(validateCleanupPath('\\\\server\\share\\file.txt').allowed, false);
  assert.equal(validateCleanupPath('\\\\?\\C:\\Windows\\Temp\\a.txt').allowed, false);
  assert.equal(validateCleanupPath(os.homedir()).allowed, false);
  assert.equal(validateCleanupPath(PLUGIN_ROOT).allowed, false);
  assert.equal(validateCleanupPath(path.join(PLUGIN_ROOT, 'lib')).allowed, false);

  const stateDir = path.join(os.tmpdir(), 'isolated-state-dir-guard');
  assert.equal(validateCleanupPath(stateDir, { stateDir }).allowed, false);
  assert.equal(validateCleanupPath(path.join(stateDir, 'audit-log.jsonl'), { stateDir }).allowed, false);
  assert.equal(validateCleanupPath(path.dirname(stateDir), { stateDir }).allowed, false);

  // Even if process.cwd() is os.tmpdir(), disposable files inside os.tmpdir() (outside stateDir) remain allowed
  const disposable = path.join(os.tmpdir(), 'disposable-safe-fixture.txt');
  assert.equal(validateCleanupPath(disposable, { stateDir }).allowed, true);
  assert.equal(validateCleanupPath('C:\\Windows\\Temp\\safe-temp-file.tmp', { stateDir }).allowed, true);
});

test('Path Guard blocks NTFS junctions on target and ancestor directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-junction-'));
  try {
    const realTarget = path.join(root, 'real-dir');
    const junctionPath = path.join(root, 'junction-dir');
    fs.mkdirSync(realTarget, { recursive: true });
    fs.writeFileSync(path.join(realTarget, 'inside.txt'), 'hello');
    fs.symlinkSync(realTarget, junctionPath, 'junction');

    const jCheck = validateCleanupPath(junctionPath);
    assert.equal(jCheck.allowed, false);
    assert.match(jCheck.reason ?? '', /junction|symbolic link/i);

    const nestedCheck = validateCleanupPath(path.join(junctionPath, 'inside.txt'));
    assert.equal(nestedCheck.allowed, false);
    assert.match(nestedCheck.reason ?? '', /junction|symbolic link/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Tree, Duplicate, and Dev-Artifact scanners operate accurately on disposable fixtures', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-scanners-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'backup'), { recursive: true });
    const dupBuf = Buffer.alloc(64 * 1024, 0x41);
    fs.writeFileSync(path.join(root, 'docs', 'report.bin'), dupBuf);
    fs.writeFileSync(path.join(root, 'backup', 'report-copy.bin'), dupBuf);
    fs.writeFileSync(path.join(root, 'docs', 'unique.txt'), 'unique payload');

    const proj = path.join(root, 'sample-project');
    fs.mkdirSync(path.join(proj, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"sample"}');
    fs.writeFileSync(path.join(proj, 'node_modules', 'pkg', 'index.js'), Buffer.alloc(2048, 0x62));

    const tree = await scanDirectoryTree(root);
    assert.ok(tree.totalFiles >= 4);
    assert.ok(tree.totalBytes > 128 * 1024);
    assert.equal(tree.largestFiles[0].bytes, 64 * 1024);

    const dups = await scanDuplicates(root, { minSizeBytes: 1024 });
    assert.equal(dups.duplicateGroups.length, 1);
    assert.equal(dups.duplicateGroups[0].files.length, 2);
    assert.equal(dups.duplicateGroups[0].wastedBytes, 64 * 1024);
    assert.equal(dups.duplicateGroups[0].files.filter((f) => f.recommendedKeep).length, 1);

    const dev = await scanDevArtifacts(root, { minBytes: 100 });
    assert.equal(dev.artifacts.length, 1);
    assert.equal(dev.artifacts[0].artifactName, 'node_modules');
    assert.equal(dev.artifacts[0].projectName, 'sample-project');
    assert.equal(dev.artifacts[0].bytes, 2048);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ApprovalQueue enforces Path Guard, exact item matching, human approval, TOCTOU identity, and appends audit log', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-'));
  const stateDir = path.join(root, 'state');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  const disposable = path.join(workDir, 'to-recycle.txt');
  const swapped = path.join(workDir, 'swapped.txt');
  fs.writeFileSync(disposable, 'safe test payload');
  fs.writeFileSync(swapped, 'initial payload');

  const removed = [];
  const recycleFn = createMockRecycle(removed);

  try {
    const store = new ApprovalQueueStore({ stateDir, recycleFn });
    const plan = store.createPlan({
      title: 'Disposable Plan',
      summary: 'Test safety and audit',
      source: 'dsh-agent',
      items: [
        {
          label: 'Protected system dir',
          path: 'C:\\Windows\\System32',
          category: 'custom',
          risk: 'safe',
          estimatedBytes: 100,
          reason: 'Should be overridden to protected',
        },
        {
          label: 'to-recycle.txt',
          path: disposable,
          category: 'custom',
          risk: 'review',
          estimatedBytes: 17,
          reason: 'Disposable test fixture',
        },
        {
          label: 'swapped.txt',
          path: swapped,
          category: 'custom',
          risk: 'safe',
          estimatedBytes: 15,
          reason: 'Will be swapped before execution',
        },
      ],
    });

    const protectedItem = plan.items.find((i) => i.label === 'Protected system dir');
    const safeItem = plan.items.find((i) => i.label === 'to-recycle.txt');
    const swappedItem = plan.items.find((i) => i.label === 'swapped.txt');

    assert.equal(protectedItem.risk, 'protected');
    assert.ok(protectedItem.blockedReason);
    assert.equal(safeItem.selectedByDefault, false);

    // Reject unknown item IDs and protected items
    await assert.rejects(() => store.executePlan(plan.id, ['non-existent-id']), /Unknown plan item/);
    await assert.rejects(() => store.executePlan(plan.id, [protectedItem.id]), /protected/i);
    await assert.rejects(() => store.executePlan(plan.id, []), /at least one item/i);

    // Reject if confirmExecution returns false
    await assert.rejects(
      () => store.executePlan(plan.id, [safeItem.id], { confirmExecution: async () => false }),
      /Human approval/i,
    );
    assert.equal(fs.existsSync(disposable), true);
    assert.equal(store.getPlan(plan.id).status, 'pending');

    // Swap swapped.txt for a brand-new file (different inode/birthtime) to trigger TOCTOU identity guard
    fs.unlinkSync(swapped);
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(swapped, 'replaced file');

    const audit = await store.executePlan(plan.id, [safeItem.id, swappedItem.id], {
      confirmExecution: async () => true,
    });

    assert.equal(audit.action, 'recycle-bin');
    assert.equal(audit.succeededCount, 1);
    assert.equal(audit.failedCount, 1);
    assert.deepEqual(removed, [path.resolve(disposable)]);
    assert.equal(fs.existsSync(disposable), false);
    assert.equal(fs.existsSync(swapped), true);

    const swapOutcome = audit.outcomes.find((o) => o.label === 'swapped.txt');
    assert.equal(swapOutcome.ok, false);
    assert.match(swapOutcome.error ?? '', /identity changed/i);

    // Audit log is appended & paginated
    const logPage = store.readAuditLog({ limit: 10, offset: 0 });
    assert.equal(logPage.total, 1);
    assert.equal(logPage.entries[0].planId, plan.id);
    assert.ok(fs.existsSync(path.join(stateDir, 'approval-queue.json')));
    assert.ok(fs.existsSync(path.join(stateDir, 'audit-log.jsonl')));

    // Cannot re-execute or dismiss an executed plan
    await assert.rejects(() => store.executePlan(plan.id, [safeItem.id]), /executed/);
    assert.throws(() => store.dismissPlan(plan.id), /already executed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('moveToRecycleBin contents mode skips recent files and symlinks/junctions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-contents-'));
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  const oldFile = path.join(cacheDir, 'old.log');
  const freshFile = path.join(cacheDir, 'fresh.log');
  const linkedTarget = path.join(root, 'outside');
  const linkedDir = path.join(cacheDir, 'link-dir');
  fs.mkdirSync(linkedTarget, { recursive: true });
  fs.writeFileSync(path.join(linkedTarget, 'keep.txt'), 'do not touch');
  fs.writeFileSync(oldFile, 'old content');
  fs.writeFileSync(freshFile, 'fresh content');
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
  fs.utimesSync(oldFile, tenDaysAgo, tenDaysAgo);
  fs.symlinkSync(linkedTarget, linkedDir, 'junction');

  const removed = [];
  try {
    const outcomes = await moveToRecycleBin(
      [{ path: cacheDir, mode: 'contents', minAgeDays: 3 }],
      { recycleFn: createMockRecycle(removed) },
    );
    assert.equal(outcomes[0].ok, true);
    assert.deepEqual(removed, [path.resolve(oldFile)]);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(freshFile), true);
    assert.equal(fs.existsSync(path.join(linkedTarget, 'keep.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SafeAutoCleaner and DiskMonitorScheduler default OFF and isolate to stateDir', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-policy-mon-'));
  const stateDir = path.join(root, 'state');
  const fakeLocal = path.join(root, 'LocalAppData');
  const npmCache = path.join(fakeLocal, 'npm-cache');
  fs.mkdirSync(npmCache, { recursive: true });
  fs.writeFileSync(path.join(npmCache, 'pkg.tgz'), Buffer.alloc(1024, 0x7a));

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

  try {
    const resolved = resolveTargets(['npm-cache'], undefined, { env: fakeEnv, stateDir });
    assert.equal(resolved.length, 1);
    assert.deepEqual(resolved[0].paths, [npmCache]);

    const measured = await scanCatalog(['npm-cache'], undefined, { env: fakeEnv, stateDir });
    assert.equal(measured[0].bytes, 1024);

    const engine = createDiskEngine({
      stateDir,
      env: fakeEnv,
      recycleFn: createMockRecycle(removed),
      getDrives: () => [{ root: 'C:\\', total: 100 * 1024 ** 3, free: 5 * 1024 ** 3, used: 95 * 1024 ** 3 }],
    });

    // Default OFF assertions
    const policy = engine.autoCleaner.getPolicy();
    assert.equal(policy.allowAgentAutoClean, false);
    assert.equal(policy.autoCleanOnAlert, false);

    const monState = engine.monitor.getState();
    assert.equal(monState.enabled, false);
    engine.monitor.start();
    assert.equal(engine.monitor.timer, null);

    // Refuses agent auto-clean when disabled
    const blocked = await engine.autoCleaner.runSafeAutoClean({ source: 'dsh-agent', targetIds: ['npm-cache'] });
    assert.equal(blocked.executed, false);
    assert.equal(fs.existsSync(path.join(npmCache, 'pkg.tgz')), true);

    // Enable policy -> cleans safe target only, skips non-safe
    engine.autoCleaner.updatePolicy({ allowAgentAutoClean: true });
    const res = await engine.autoCleaner.runSafeAutoClean({
      source: 'dsh-agent',
      targetIds: ['npm-cache', 'chrome-cache'],
    });
    assert.equal(res.executed, true);
    assert.deepEqual(res.targetsCleaned, ['npm-cache']);
    assert.ok(res.skippedNonSafe.includes('chrome-cache'));
    assert.equal(res.bytesReclaimed, 1024);
    assert.equal(fs.existsSync(path.join(npmCache, 'pkg.tgz')), false);
    assert.equal(engine.queue.readAuditLog().total, 1);

    // Monitor check raises alert on low mock drive, ack clears it
    const check = engine.monitor.checkNow();
    assert.equal(check.newAlerts.length, 1);
    assert.equal(check.newAlerts[0].severity, 'critical');
    const ack = engine.monitor.acknowledgeAlerts({ alertId: check.newAlerts[0].id });
    assert.equal(ack.acknowledgedCount, 1);
    assert.equal(ack.remainingActiveCount, 0);

    engine.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DiskMonitorScheduler normalizes drive spellings and upserts thresholds per drive', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-monitor-drives-'));
  const GB = 1024 ** 3;
  try {
    const monitor = new DiskMonitorScheduler({
      stateDir: root,
      getDrives: () => [
        { root: 'C:' + path.sep, total: 100 * GB, free: 4 * GB, used: 96 * GB },
        { root: 'D:' + path.sep, total: 100 * GB, free: 50 * GB, used: 50 * GB },
      ],
    });

    const state = monitor.updateConfig({ thresholds: [{ drive: 'd', warnFreePercent: 60, minFreeGb: 1 }] });
    assert.deepEqual(
      state.thresholds.map((t) => t.drive),
      ['C:' + path.sep, 'D:' + path.sep],
      'a rule for one drive must not drop the other drive rule',
    );
    assert.equal(state.thresholds[1].warnFreePercent, 60);

    monitor.updateConfig({ thresholds: [{ drive: 'c:/', enabled: false }] });
    const check = monitor.checkNow();
    assert.deepEqual(
      check.newAlerts.map((a) => a.drive),
      ['D:' + path.sep],
      'c:/ must address C:, which is now disabled; D: is under its 60% warning',
    );
    monitor.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
