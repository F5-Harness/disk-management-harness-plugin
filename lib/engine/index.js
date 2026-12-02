import { ApprovalQueueStore } from './approval-queue.js';
import { SafeAutoCleaner } from './auto-cleaner.js';
import {
  getCacheTargets,
  getDrives,
  hasCacheTarget,
  invalidateDiskAudit,
  NOTE_MEANING,
  readLegacyCleanerHistory,
  runDiskAudit,
  scanCacheTargets,
} from './cleaner-core/adapter.js';
import { scanDevArtifacts } from './dev-artifacts-scanner.js';
import { scanDuplicates } from './duplicate-scanner.js';
import { DiskMonitorScheduler } from './monitor-scheduler.js';
import {
  captureFileIdentity,
  revalidateTargetForRecycle,
  validateCleanupPath,
  validateScanPath,
} from './path-guard.js';
import { moveToRecycleBin } from './recycle-bin.js';
import {
  getHostOwnedRoots,
  getProtectedRoots,
  PLUGIN_ROOT,
  resolveLegacyHistoryDir,
  resolveStateDir,
} from './state-paths.js';
import { scanDirectoryTree } from './tree-scanner.js';

export function createDiskEngine(options = {}) {
  const stateDir = resolveStateDir(options);
  const legacyHistoryDir = resolveLegacyHistoryDir({ ...options, stateDir });
  const engineOpts = { ...options, stateDir, legacyHistoryDir };

  const queue = new ApprovalQueueStore(engineOpts);
  const autoCleaner = new SafeAutoCleaner(engineOpts, queue);
  const monitor = new DiskMonitorScheduler(engineOpts);

  const drivesFn = options.getDrives ?? getDrives;
  const cacheTargetsFn = options.getCacheTargets ?? ((only, drive) => getCacheTargets(only, drive, engineOpts));
  const scanCacheFn = options.scanCacheTargets ?? ((only, drive) => scanCacheTargets(only, drive, engineOpts));
  const auditFn = options.runDiskAudit ?? ((force = false) => runDiskAudit(force, engineOpts));

  return {
    stateDir,
    legacyHistoryDir,
    queue,
    autoCleaner,
    monitor,
    getDrives: drivesFn,
    getCacheTargets: cacheTargetsFn,
    scanCacheTargets: scanCacheFn,
    runDiskAudit: auditFn,
    scanDirectoryTree,
    scanDuplicates,
    scanDevArtifacts,
    validateCleanupPath: (p) => validateCleanupPath(p, engineOpts),
    validateScanPath,
    dispose() {
      monitor.stop();
    },
  };
}

export {
  ApprovalQueueStore,
  SafeAutoCleaner,
  DiskMonitorScheduler,
  NOTE_MEANING,
  PLUGIN_ROOT,
  resolveStateDir,
  resolveLegacyHistoryDir,
  getHostOwnedRoots,
  getProtectedRoots,
  validateCleanupPath,
  validateScanPath,
  captureFileIdentity,
  revalidateTargetForRecycle,
  moveToRecycleBin,
  scanDirectoryTree,
  scanDuplicates,
  scanDevArtifacts,
  getDrives,
  getCacheTargets,
  hasCacheTarget,
  scanCacheTargets,
  runDiskAudit,
  invalidateDiskAudit,
  readLegacyCleanerHistory,
};
