import {
  drives as coreDrives,
  hasTarget as coreHasTarget,
  resolveTargets as coreResolveTargets,
  scan as coreScan,
} from './catalog.js';
import {
  areaPaths as coreAreaPaths,
  audit as coreAudit,
  invalidateAudit as coreInvalidateAudit,
} from './audit.js';
import {
  appendRun as coreAppendRun,
  readRuns as coreReadRuns,
} from './history.js';

export const NOTE_MEANING = {
  'in-use': 'Some files may be locked by running apps; only files older than minAgeDays are targeted.',
  rebuild: 'The application will recreate this cache on next launch.',
  elevation: 'Windows requires Administrator privileges for this system folder.',
  rollback: 'Previous version retained for installer rollback; current version stays intact.',
  superseded: 'Update package older than or superseded by the installed version.',
  'pending-update': 'Recently downloaded update package kept until past safety age.',
  history: 'Historical edit/session snapshot no longer read at runtime.',
  duplicate: 'Byte-identical duplicate of another toolchain directory.',
  'database-backup': 'Pre-upgrade database backup kept beside the live database.',
  orphan: 'Orphaned data directory from an inactive or uninstalled application.',
  irreversible: 'Windows Recycle Bin — emptying it cannot be undone.',
};

export function getDrives() {
  return coreDrives().map((d) => ({
    root: d.root,
    total: d.total,
    free: d.free,
    used: d.used,
  }));
}

export function getCacheTargets(only, drive, options = {}) {
  return coreResolveTargets(only, drive, options);
}

export function hasCacheTarget(id) {
  return Boolean(coreHasTarget(id));
}

export async function scanCacheTargets(only, drive, options = {}) {
  return coreScan(only, drive, options);
}

export async function runDiskAudit(force = false, options = {}) {
  return coreAudit({ force, ...options });
}

export function invalidateDiskAudit() {
  coreInvalidateAudit();
}

export function getAuditAreaPaths(areaId, envMap) {
  const res = coreAreaPaths(areaId, envMap);
  return Array.isArray(res) ? res : [];
}

export function readLegacyCleanerHistory(limit = 50, options = {}) {
  return coreReadRuns(limit, options) ?? [];
}

export function appendLegacyCleanerHistory(record, options = {}) {
  try {
    coreAppendRun(record, options);
  } catch {
    // Non-fatal: primary audit-log.jsonl records every execution independently.
  }
}
