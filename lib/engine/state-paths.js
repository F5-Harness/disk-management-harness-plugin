import os from 'node:os';
import path from 'node:path';

/**
 * Plugin installation root derived from module location (never process.cwd()).
 */
export const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..', '..');

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Resolve primary plugin state dir:
 * `options.stateDir` > `DSH_DISK_MANAGEMENT_HOME` > `%USERPROFILE%\.dsh\disk-management`.
 */
export function resolveStateDir(options = {}) {
  const explicit = nonEmpty(options.stateDir ?? options.dataDir);
  if (explicit) return path.resolve(explicit);

  const envMap = options.env ?? process.env;
  const override = nonEmpty(envMap.DSH_DISK_MANAGEMENT_HOME);
  if (override) return path.resolve(override);

  const home = nonEmpty(envMap.USERPROFILE) ?? nonEmpty(envMap.HOME) ?? os.homedir();
  return path.join(home, '.dsh', 'disk-management');
}

/**
 * Resolve legacy `dsh-disk-cleaner` history directory without leaking test runs into real home.
 */
export function resolveLegacyHistoryDir(options = {}) {
  const explicit = nonEmpty(options.legacyHistoryDir);
  if (explicit) return path.resolve(explicit);

  const envMap = options.env ?? process.env;
  const dshHome = nonEmpty(envMap.DSH_HOME);
  if (dshHome) return path.join(path.resolve(dshHome), 'dsh-disk-cleaner');

  const stateDir = resolveStateDir(options);
  return path.join(path.dirname(stateDir), 'dsh-disk-cleaner');
}

/**
 * Collect host-owned DSH application directories that must never be deleted.
 */
export function getHostOwnedRoots(envMap = process.env) {
  const out = [];
  const roaming = nonEmpty(envMap.APPDATA);
  if (roaming) out.push(path.join(roaming, '@deepseek-ai', 'dsh-desktop'));

  for (const root of [nonEmpty(envMap.LOCALAPPDATA), roaming]) {
    if (!root) continue;
    out.push(
      path.join(root, '@deepseek-ai', 'dsh-desktop-updater'),
      path.join(root, 'deepseek-ai-dsh-desktop'),
      path.join(root, 'deepseek-ai-dsh-desktop-updater'),
    );
  }
  return out;
}

/**
 * Compute all protected plugin, state, legacy-history, and host roots without `process.cwd()`.
 */
export function getProtectedRoots(options = {}) {
  const envMap = options.env ?? process.env;
  const stateDir = resolveStateDir(options);
  const legacyDir = resolveLegacyHistoryDir({ ...options, stateDir });
  const extra = Array.isArray(options.protectedRoots) ? options.protectedRoots.filter(Boolean) : [];
  return [
    PLUGIN_ROOT,
    stateDir,
    legacyDir,
    ...getHostOwnedRoots(envMap),
    ...extra.map((p) => path.resolve(p)),
  ];
}
