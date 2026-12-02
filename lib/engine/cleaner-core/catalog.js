/**
 * Known-safe cleanup targets and read-only measurement over them.
 *
 * Safety rules preserved from dsh-disk-cleaner:
 *  - Read-only discovery and measurement only; no permanent unlink/rmdir exposed.
 *  - Resolved targets must sit inside the environment root they were built from (after realpath).
 *  - Symlinks and NTFS junctions met during a walk are skipped, never followed.
 *  - Plugin, state, legacy history, and host-owned DSH directories are always excluded.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getProtectedRoots } from '../state-paths.js';

const { promises: fsp } = fs;

const DAY = 86_400_000;
const MAX_ENTRIES = 2_000_000;
const SCAN_CONCURRENCY = 4;

const getEnv = (envMap, name) => {
  const value = envMap[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
};

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function statReal(p) {
  const prior = process.noAsar;
  process.noAsar = true;
  try {
    return fs.statSync(p);
  } finally {
    process.noAsar = prior;
  }
}

const isFile = (p) => {
  try {
    return statReal(p).isFile();
  } catch {
    return false;
  }
};

const listDir = (parent) => {
  try {
    return fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return [];
  }
};

const subdirs = (parent, names) => {
  const out = [];
  if (!isDir(parent)) return out;
  for (const name of names) {
    const candidate = path.join(parent, name);
    if (isDir(candidate)) out.push(candidate);
  }
  return out;
};

const compareVersion = (a, b) => {
  const pa = a.split(/[._-]/);
  const pb = b.split(/[._-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const na = Number(pa[i]);
    const nb = Number(pb[i]);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na - nb;
      continue;
    }
    const cmp = String(pa[i] ?? '').localeCompare(String(pb[i] ?? ''));
    if (cmp !== 0) return cmp;
  }
  return 0;
};

const recycleBins = () => {
  const out = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const base = `${letter}:\\$Recycle.Bin`;
    if (!isDir(base)) continue;
    for (const entry of listDir(base)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!/^S-1-5-/.test(entry.name)) continue;
      out.push(path.join(base, entry.name));
    }
  }
  return out;
};

export const appVersionDirs = (envMap = process.env) => {
  const programs = path.join(getEnv(envMap, 'LOCALAPPDATA') ?? '', 'Programs');
  if (!isDir(programs)) return [];
  const out = [];
  for (const app of listDir(programs)) {
    if (!app.isDirectory() || app.isSymbolicLink()) continue;
    const appDir = path.join(programs, app.name);
    for (const inner of listDir(appDir)) {
      if (!inner.isDirectory() || inner.isSymbolicLink()) continue;
      if (!/versions?$/i.test(inner.name) && !/_old$/i.test(inner.name)) continue;
      const holder = path.join(appDir, inner.name);
      const versions = listDir(holder)
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .map((entry) => entry.name)
        .sort(compareVersion);
      if (versions.length < 2) continue;
      for (const name of versions.slice(0, -1)) out.push(path.join(holder, name));
    }
  }
  return out;
};

const appUpdaters = (envMap) => {
  const out = [];
  for (const root of [getEnv(envMap, 'LOCALAPPDATA'), getEnv(envMap, 'APPDATA')]) {
    if (root === undefined || !isDir(root)) continue;
    for (const entry of listDir(root)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!/-updater$/i.test(entry.name)) continue;
      out.push(path.join(root, entry.name));
    }
  }
  return out;
};

const browserCaches = (userData) => {
  if (!isDir(userData)) return [];
  const out = [];
  for (const entry of listDir(userData)) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const profile = path.join(userData, entry.name);
    out.push(...subdirs(profile, ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'ShaderCache', 'GrShaderCache']));
  }
  return out;
};

const pooledOldVersions = (pool, pattern) => {
  if (!isDir(pool)) return [];
  const families = new Map();
  for (const entry of listDir(pool)) {
    if (entry.isSymbolicLink()) continue;
    const match = pattern.exec(entry.name);
    if (match === null) continue;
    const [, base, version] = match;
    if (!families.has(base)) families.set(base, []);
    families.get(base).push({ name: entry.name, version });
  }
  const out = [];
  for (const list of families.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => compareVersion(a.version, b.version));
    for (const older of list.slice(0, -1)) out.push(path.join(pool, older.name));
  }
  return out;
};

const installedAppVersions = (appRoot) => {
  if (!isDir(appRoot)) return [];
  return listDir(appRoot)
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => /^[0-9][0-9._]*$/.test(name));
};

const ftnnAppliedPatches = (envMap) => {
  const programFiles = getEnv(envMap, 'ProgramFiles');
  if (programFiles === undefined) return [];
  const installed = installedAppVersions(path.join(programFiles, 'FTNN', 'app')).sort(compareVersion);
  if (installed.length === 0) return [];
  const newestBuild = Number(installed[installed.length - 1].split('.').pop());
  if (!Number.isFinite(newestBuild)) return [];
  const liveUpdate = path.join(getEnv(envMap, 'APPDATA') ?? '', 'FTNN', '2.0', 'LiveUpdate', 'win_qtnn');
  const out = [];
  for (const entry of listDir(liveUpdate)) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const match = /^Download-[0-9]+-([0-9]+)-[0-9a-f]+\.spd$/i.exec(entry.name);
    if (match === null) continue;
    if (Number(match[1]) < newestBuild) out.push(path.join(liveUpdate, entry.name));
  }
  return out;
};

const LOG_DAY = /^(\d{4})-?(\d{2})-?(\d{2})$/;

const datedLogDirs = (roots) => {
  const out = [];
  for (const root of roots) {
    for (const entry of listDir(root)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (LOG_DAY.exec(entry.name) === null) continue;
      out.push(path.join(root, entry.name));
    }
  }
  return out;
};

const repeatedSiblings = (parent, metaName, key) => {
  if (!isDir(parent)) return [];
  const groups = new Map();
  for (const entry of listDir(parent)) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const abs = path.join(parent, entry.name);
    let stamp;
    try {
      stamp = JSON.parse(fs.readFileSync(path.join(abs, metaName), 'utf8'))[key];
    } catch {
      continue;
    }
    if (typeof stamp !== 'string' || stamp === '') continue;
    if (!groups.has(stamp)) groups.set(stamp, []);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(abs).mtimeMs;
    } catch {
      /* unreadable sorts last */
    }
    groups.get(stamp).push({ abs, mtimeMs });
  }
  const out = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const older of list.slice(1)) out.push(older.abs);
  }
  return out;
};

const keepNewestChild = (parent) => {
  if (!isDir(parent)) return [];
  const stamped = listDir(parent)
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => {
      const abs = path.join(parent, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(abs).mtimeMs;
      } catch {
        /* unreadable sorts last */
      }
      return { abs, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (stamped.length < 2) return [];
  return stamped.slice(1).map((item) => item.abs);
};

const vscodeSuperseded = (envMap) => {
  const appDir = path.join(getEnv(envMap, 'LOCALAPPDATA') ?? '', 'Programs', 'Microsoft VS Code');
  if (!isDir(appDir)) return [];
  const out = [];
  let live = '';
  try {
    const launcher = fs.readFileSync(path.join(appDir, 'bin', 'code.cmd'), 'utf8');
    const match = /[\\/]([0-9a-f]{10,})[\\/]/.exec(launcher);
    if (match !== null) live = match[1];
  } catch {
    /* no launcher */
  }
  if (live !== '') {
    const builds = listDir(appDir)
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name)
      .filter((name) => /^[0-9a-f]{10,}$/.test(name));
    if (builds.length >= 2 && builds.includes(live)) {
      for (const name of builds) if (name !== live) out.push(path.join(appDir, name));
    }
  }
  for (const dir of [appDir, path.join(appDir, 'bin')]) {
    for (const entry of listDir(dir)) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const match = /^old_(.+)$/.exec(entry.name);
      if (match === null) continue;
      if (!isFile(path.join(dir, match[1]))) continue;
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
};

const qoderOldVersions = (envMap) => {
  const local = getEnv(envMap, 'LOCALAPPDATA') ?? '';
  const versions = path.join(local, 'Programs', 'Qoder', '.qoder-versions');
  if (!isDir(versions)) return [];
  let live = '';
  try {
    const state = fs.readFileSync(path.join(local, 'Qoder', 'Qoder Launcher', 'state.ini'), 'utf8');
    const match = /appExecutable\s*=\s*(.+)/.exec(state);
    if (match !== null) {
      const parts = match[1].trim().split(/[\\/]/).filter(Boolean);
      const index = parts.indexOf('.qoder-versions');
      if (index !== -1 && parts[index + 1] !== undefined) live = parts[index + 1];
    }
  } catch {
    /* no state.ini */
  }
  if (live === '') return [];
  const builds = listDir(versions)
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name);
  if (builds.length < 2 || !builds.includes(live)) return [];
  return builds.filter((name) => name !== live).map((name) => path.join(versions, name));
};

const newestMtime = (dir) => {
  let newest = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let handle;
    try {
      handle = fs.opendirSync(current);
    } catch {
      continue;
    }
    try {
      let entry;
      while ((entry = handle.readSync()) !== null) {
        const abs = path.join(current, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          stack.push(abs);
          continue;
        }
        try {
          const stat = statReal(abs);
          if (stat.mtimeMs > newest) newest = stat.mtimeMs;
        } catch {
          /* unreadable */
        }
      }
    } finally {
      try {
        handle.closeSync();
      } catch {
        /* already closed */
      }
    }
  }
  return newest;
};

const GROUP_OF = {
  temp: 'system',
  'windows-temp': 'system',
  'windows-update': 'system',
  'recycle-bin': 'system',
  'inet-cache': 'system',
  'crash-dumps': 'system',
  'npm-cache': 'dev',
  'pnpm-store': 'dev',
  'pip-cache': 'dev',
  'uv-cache': 'dev',
  'code-cache': 'dev',
  'editor-builds': 'dev',
  'editor-server-bundles': 'dev',
  'toolchain-snapshots': 'dev',
  'chrome-cache': 'browser',
  'edge-cache': 'browser',
  'app-caches': 'app',
  'app-logs': 'app',
  'app-temp': 'app',
  'agent-app-caches': 'app',
  'app-data-caches': 'app',
  'agent-logs': 'app',
  'rotated-logs': 'app',
  'app-updaters': 'updates',
  'update-packages': 'updates',
  'plugin-old-versions': 'updates',
  'qoder-old-versions': 'updates',
  'office-update-cache': 'updates',
  'session-backups': 'history',
  'rewind-snapshots': 'history',
  'database-backups': 'history',
  'orphan-app-data': 'orphan',
};

const CATALOG = [
  {
    id: 'temp',
    kind: 'aged',
    minAgeDays: 1,
    risk: 'caution',
    note: 'in-use',
    roots: ['TEMP', 'LOCALAPPDATA'],
    paths: (e) => [getEnv(e, 'TEMP'), getEnv(e, 'TMP'), path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'Temp')],
  },
  {
    id: 'windows-temp',
    kind: 'aged',
    minAgeDays: 1,
    risk: 'caution',
    note: 'in-use',
    roots: ['SystemRoot'],
    paths: (e) => [path.join(getEnv(e, 'SystemRoot') ?? 'C:\\Windows', 'Temp')],
  },
  {
    id: 'npm-cache',
    kind: 'purge',
    risk: 'safe',
    roots: ['LOCALAPPDATA'],
    paths: (e) => [path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'npm-cache')],
  },
  {
    id: 'pnpm-store',
    kind: 'purge',
    risk: 'safe',
    roots: ['LOCALAPPDATA'],
    paths: (e) => [
      path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'pnpm', 'store'),
      path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'pnpm', 'package-manager-store'),
      path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'pnpm-cache'),
    ],
  },
  {
    id: 'pip-cache',
    kind: 'purge',
    risk: 'safe',
    roots: ['LOCALAPPDATA'],
    paths: (e) => [path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'pip', 'Cache')],
  },
  {
    id: 'uv-cache',
    kind: 'purge',
    risk: 'safe',
    roots: ['LOCALAPPDATA'],
    paths: (e) => [path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'uv', 'cache')],
  },
  {
    id: 'crash-dumps',
    kind: 'purge',
    risk: 'safe',
    roots: ['LOCALAPPDATA'],
    paths: (e) => [path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'CrashDumps')],
  },
  {
    id: 'chrome-cache',
    kind: 'purge',
    risk: 'caution',
    note: 'rebuild',
    roots: ['LOCALAPPDATA'],
    paths: (e) => browserCaches(path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'Google', 'Chrome', 'User Data')),
  },
  {
    id: 'edge-cache',
    kind: 'purge',
    risk: 'caution',
    note: 'rebuild',
    roots: ['LOCALAPPDATA'],
    paths: (e) => browserCaches(path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'Microsoft', 'Edge', 'User Data')),
  },
  {
    id: 'code-cache',
    kind: 'purge',
    risk: 'caution',
    note: 'rebuild',
    roots: ['APPDATA'],
    paths: (e) =>
      subdirs(getEnv(e, 'APPDATA') ?? '', [
        path.join('Code', 'Cache'),
        path.join('Code', 'CachedData'),
        path.join('Code', 'CachedExtensionVSIXs'),
      ]),
  },
  {
    id: 'windows-update',
    kind: 'purge',
    risk: 'caution',
    note: 'elevation',
    roots: ['SystemRoot'],
    paths: (e) => [path.join(getEnv(e, 'SystemRoot') ?? 'C:\\Windows', 'SoftwareDistribution', 'Download')],
  },
  {
    id: 'recycle-bin',
    kind: 'purge',
    risk: 'caution',
    note: 'irreversible',
    roots: [],
    paths: () => recycleBins(),
  },
  {
    id: 'inet-cache',
    kind: 'purge',
    risk: 'caution',
    note: 'rebuild',
    roots: ['LOCALAPPDATA'],
    paths: (e) => [path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'Microsoft', 'Windows', 'INetCache')],
  },
  {
    id: 'app-updaters',
    kind: 'aged',
    minAgeDays: 3,
    risk: 'caution',
    note: 'pending-update',
    roots: ['LOCALAPPDATA', 'APPDATA'],
    paths: (e) => appUpdaters(e),
  },
  {
    id: 'app-caches',
    kind: 'purge',
    risk: 'caution',
    note: 'rebuild',
    roots: ['APPDATA'],
    paths: (e) => {
      const roaming = getEnv(e, 'APPDATA') ?? '';
      return [
        path.join(roaming, 'kingsoft', 'wps', 'addons', 'data', 'win-i386', 'cef', '2', 'cache'),
        path.join(roaming, 'FTNN', '2.0', 'Common', 'cef_cache'),
        ...subdirs(path.join(roaming, 'com.qoder.app.stable'), ['Cache', 'Code Cache']),
        ...subdirs(path.join(roaming, 'Trae CN'), ['Cache', 'CachedData']),
        ...subdirs(path.join(roaming, 'Trae'), ['Cache', 'CachedData']),
        ...subdirs(path.join(roaming, 'PersonalCenter'), ['Cache']),
        ...subdirs(path.join(roaming, '微信开发者工具'), ['Cache']),
        ...subdirs(path.join(roaming, '腾讯电脑管家-全局搜'), ['Cache']),
        ...subdirs(path.join(roaming, 'appGallery'), ['Crashpad']),
      ];
    },
  },
  {
    id: 'app-logs',
    kind: 'purge',
    risk: 'safe',
    roots: ['APPDATA'],
    paths: (e) => {
      const roaming = getEnv(e, 'APPDATA') ?? '';
      return [
        path.join(roaming, 'FTNN', '2.0', 'Logs'),
        path.join(roaming, 'Tencent', 'xwechat', 'log'),
        ...subdirs(path.join(roaming, 'com.qoder.app.stable'), ['logs']),
        ...subdirs(path.join(roaming, 'Trae CN'), ['logs']),
        ...subdirs(path.join(roaming, 'Trae'), ['logs']),
        ...subdirs(path.join(roaming, 'DingTalk'), ['log']),
        ...subdirs(path.join(roaming, 'PersonalCenter'), ['log']),
        ...subdirs(path.join(roaming, 'io.github.clash-verge-rev.clash-verge-rev'), ['logs']),
        ...subdirs(path.join(roaming, 'MAXHUBShare'), ['log']),
      ];
    },
  },
  {
    id: 'app-temp',
    kind: 'aged',
    minAgeDays: 2,
    risk: 'caution',
    note: 'in-use',
    roots: ['APPDATA'],
    paths: (e) => [
      path.join(getEnv(e, 'APPDATA') ?? '', 'WorkDaddy', 'client-tmp'),
      path.join(getEnv(e, 'APPDATA') ?? '', 'PersonalCenter', 'Temp'),
    ],
  },
  {
    id: 'plugin-old-versions',
    kind: 'purge',
    risk: 'caution',
    note: 'rollback',
    roots: ['APPDATA'],
    paths: (e) =>
      pooledOldVersions(
        path.join(getEnv(e, 'APPDATA') ?? '', 'kingsoft', 'wps', 'addons', 'pool', 'win-i386'),
        /^(.+)_([0-9][0-9._]*)$/,
      ),
  },
  {
    id: 'update-packages',
    kind: 'purge',
    risk: 'caution',
    note: 'superseded',
    roots: ['APPDATA'],
    paths: (e) => [
      ...ftnnAppliedPatches(e),
      ...pooledOldVersions(
        path.join(getEnv(e, 'APPDATA') ?? '', 'WorkDaddy', 'update'),
        /^(.+)-([0-9][0-9._]*)(\.[A-Za-z0-9]+)?$/,
      ),
    ],
  },
  {
    id: 'session-backups',
    kind: 'purge',
    risk: 'caution',
    note: 'history',
    roots: ['USERPROFILE'],
    paths: (e) => {
      const home = getEnv(e, 'USERPROFILE') ?? '';
      const sessions = path.join(home, '.workbuddy', 'workspace', 'sessions');
      const out = [];
      for (const entry of listDir(sessions)) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const backup = path.join(sessions, entry.name, 'modify_backup');
        if (isDir(backup)) out.push(backup);
      }
      return out;
    },
  },
  {
    id: 'agent-logs',
    kind: 'aged',
    minAgeDays: 3,
    risk: 'safe',
    roots: ['USERPROFILE'],
    paths: (e) => {
      const home = getEnv(e, 'USERPROFILE') ?? '';
      return datedLogDirs([path.join(home, '.workbuddy', 'logs'), path.join(home, '.workbuddy-ai', 'logs')]);
    },
  },
  {
    id: 'toolchain-snapshots',
    kind: 'purge',
    risk: 'caution',
    note: 'duplicate',
    roots: ['USERPROFILE'],
    paths: (e) =>
      repeatedSiblings(
        path.join(getEnv(e, 'USERPROFILE') ?? '', '.dsh', 'dsh-ops', 'bash-ipc'),
        '.ops-ipc.json',
        'patchedSha256',
      ),
  },
  {
    id: 'editor-server-bundles',
    kind: 'purge',
    risk: 'caution',
    note: 'superseded',
    roots: ['USERPROFILE'],
    paths: (e) => keepNewestChild(path.join(getEnv(e, 'USERPROFILE') ?? '', 'vscode-remote-wsl', 'stable')),
  },
  {
    id: 'database-backups',
    kind: 'purge',
    risk: 'caution',
    note: 'database-backup',
    roots: ['USERPROFILE'],
    paths: (e) => {
      const data = path.join(getEnv(e, 'USERPROFILE') ?? '', 'Zotero');
      return listDir(data)
        .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
        .filter((entry) => /\.sqlite[0-9.]*\.bak$/i.test(entry.name))
        .map((entry) => path.join(data, entry.name));
    },
  },
  {
    id: 'editor-builds',
    kind: 'purge',
    risk: 'caution',
    note: 'superseded',
    roots: ['LOCALAPPDATA'],
    paths: (e) => vscodeSuperseded(e),
  },
  {
    id: 'agent-app-caches',
    kind: 'purge',
    risk: 'caution',
    note: 'rebuild',
    roots: ['USERPROFILE'],
    paths: (e) => {
      const home = getEnv(e, 'USERPROFILE') ?? '';
      const out = [];
      for (const name of ['.workbuddy', '.workbuddy-ai']) {
        const app = path.join(home, name, 'app');
        out.push(...subdirs(path.join(app, 'session'), ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'ShaderCache']));
        out.push(...subdirs(app, ['cache', 'CodeCache']));
      }
      return out;
    },
  },
  {
    id: 'rewind-snapshots',
    kind: 'aged',
    minAgeDays: 30,
    risk: 'caution',
    note: 'history',
    roots: ['USERPROFILE'],
    paths: (e) => {
      const root = path.join(getEnv(e, 'USERPROFILE') ?? '', '.dsh', 'rewind-snapshots');
      return listDir(root)
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .map((entry) => path.join(root, entry.name));
    },
  },
  {
    id: 'rotated-logs',
    kind: 'aged',
    minAgeDays: 3,
    risk: 'safe',
    roots: ['USERPROFILE'],
    paths: (e) => {
      const home = getEnv(e, 'USERPROFILE') ?? '';
      const out = [];
      for (const name of ['.workbuddy', '.workbuddy-ai', '.qoder', '.zcode', '.codebuddy']) {
        const logs = path.join(home, name, 'logs');
        for (const entry of listDir(logs)) {
          if (!entry.isFile() || entry.isSymbolicLink()) continue;
          if (!/\.(old\.log|log\.[0-9]+)$/i.test(entry.name)) continue;
          out.push(path.join(logs, entry.name));
        }
      }
      return out;
    },
  },
  {
    id: 'qoder-old-versions',
    kind: 'purge',
    risk: 'caution',
    note: 'rollback',
    roots: ['LOCALAPPDATA'],
    paths: (e) => qoderOldVersions(e),
  },
  {
    id: 'orphan-app-data',
    kind: 'purge',
    risk: 'caution',
    note: 'orphan',
    roots: ['LOCALAPPDATA'],
    paths: (e) => {
      const guild = path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'Tencent', 'QQGuild');
      const recent = newestMtime(guild) > Date.now() - 30 * DAY;
      return isDir(guild) && !recent ? [guild] : [];
    },
  },
  {
    id: 'app-data-caches',
    kind: 'aged',
    minAgeDays: 7,
    risk: 'caution',
    note: 'rebuild',
    roots: ['LOCALAPPDATA'],
    paths: (e) => {
      const local = getEnv(e, 'LOCALAPPDATA') ?? '';
      const wechatData = path.join(local, '微信开发者工具', 'User Data');
      const wechat = [];
      for (const entry of listDir(wechatData)) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        wechat.push(...subdirs(path.join(wechatData, entry.name), ['WeappPlugin', 'WeappForeignPkgs', 'WeappVendor']));
      }
      return [
        path.join(local, 'electron', 'Cache'),
        ...subdirs(path.join(local, 'DingTalk_108'), ['Cache', 'Code Cache', 'Service Worker']),
        ...subdirs(path.join(local, 'JianyingPro', 'User Data'), ['Cache', 'Resources']),
        ...wechat,
      ].filter((candidate) => isDir(candidate));
    },
  },
  {
    id: 'office-update-cache',
    kind: 'purge',
    risk: 'caution',
    note: 'superseded',
    roots: ['LOCALAPPDATA'],
    paths: (e) => [path.join(getEnv(e, 'LOCALAPPDATA') ?? '', 'Microsoft', 'Office', 'SolutionPackages')],
  },
];

const byId = new Map(CATALOG.map((entry) => [entry.id, entry]));

const tooBroad = (abs) => {
  const parts = path.resolve(abs).split(path.sep).filter(Boolean);
  return parts.length < 3 || /^[A-Za-z]:$/.test(path.resolve(abs));
};

const realOrSelf = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

const within = (abs, root) => {
  const a = realOrSelf(abs).toLowerCase();
  const r = realOrSelf(root).toLowerCase();
  const rel = path.relative(r, a);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const onDrive = (abs, drive) => {
  if (drive === undefined) return true;
  const normDrive = /^[A-Za-z]:$/.test(drive) ? `${drive}\\` : drive;
  return path.parse(abs).root.toLowerCase() === normDrive.toLowerCase();
};

export function resolveTargets(only, drive, options = {}) {
  const envMap = options.env ?? process.env;
  const selected = only === undefined ? CATALOG : CATALOG.filter((entry) => only.includes(entry.id));
  const protectedRoots = getProtectedRoots({ env: envMap, ...options });

  return selected.map((entry) => {
    const found = [];
    for (const candidate of entry.paths(envMap)) {
      if (typeof candidate !== 'string' || candidate === '') continue;
      if (tooBroad(candidate)) continue;
      if (
        protectedRoots.some(
          (root) => path.resolve(candidate).toLowerCase() === path.resolve(root).toLowerCase() || within(candidate, root),
        )
      ) {
        continue;
      }
      if (!isDir(candidate) && !isFile(candidate)) continue;
      if (!onDrive(candidate, drive)) continue;

      const declared = entry.roots.map((name) => getEnv(envMap, name)).filter(Boolean);
      const roots = declared.length > 0 ? declared : [path.parse(path.resolve(candidate)).root];
      if (!roots.some((root) => within(candidate, root))) continue;
      if (!found.includes(candidate)) found.push(candidate);
    }
    const targetDrives = [...new Set(found.map((abs) => path.parse(abs).root))];
    return {
      id: entry.id,
      kind: entry.kind,
      risk: entry.risk,
      note: entry.note ?? '',
      group: GROUP_OF[entry.id] ?? 'other',
      minAgeDays: entry.minAgeDays ?? 0,
      paths: found,
      drives: targetDrives,
    };
  });
}

export async function measurePath(abs, cutoff) {
  if (isFile(abs)) {
    try {
      const stat = statReal(abs);
      const eligible = cutoff === undefined || stat.mtimeMs <= cutoff;
      return eligible
        ? { bytes: stat.size, files: 1, totalBytes: stat.size, totalFiles: 1, truncated: false }
        : { bytes: 0, files: 0, totalBytes: stat.size, totalFiles: 1, truncated: false };
    } catch {
      return { bytes: 0, files: 0, totalBytes: 0, totalFiles: 0, truncated: false };
    }
  }
  let bytes = 0;
  let files = 0;
  let totalBytes = 0;
  let totalFiles = 0;
  let seen = 0;
  const stack = [abs];
  while (stack.length > 0 && seen < MAX_ENTRIES) {
    const dir = stack.pop();
    let handle;
    try {
      handle = await fsp.opendir(dir);
    } catch {
      continue;
    }
    try {
      for await (const entry of handle) {
        seen += 1;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          stack.push(path.join(dir, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const stat = statReal(path.join(dir, entry.name));
          totalBytes += stat.size;
          totalFiles += 1;
          if (cutoff !== undefined && stat.mtimeMs > cutoff) continue;
          bytes += stat.size;
          files += 1;
        } catch {
          /* unreadable file */
        }
      }
    } catch {
      /* unreadable dir */
    }
  }
  return { bytes, files, totalBytes, totalFiles, truncated: stack.length > 0 };
}

const measureTarget = async (target) => {
  const cutoff = target.minAgeDays > 0 ? Date.now() - target.minAgeDays * DAY : undefined;
  let bytes = 0;
  let files = 0;
  let totalBytes = 0;
  let totalFiles = 0;
  let truncated = false;
  for (const abs of target.paths) {
    const size = await measurePath(abs, cutoff);
    bytes += size.bytes;
    files += size.files;
    totalBytes += size.totalBytes;
    totalFiles += size.totalFiles;
    truncated = truncated || size.truncated === true;
  }
  return { ...target, bytes, files, totalBytes, totalFiles, truncated };
};

export async function scan(only, drive, options = {}) {
  const targets = resolveTargets(only, drive, options);
  const measured = new Array(targets.length);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const index = next;
      next += 1;
      measured[index] = await measureTarget(targets[index]);
    }
  };
  const workers = [];
  for (let i = 0; i < Math.min(SCAN_CONCURRENCY, targets.length); i += 1) workers.push(worker());
  await Promise.all(workers);
  return measured;
}

export function drives() {
  const out = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`;
    try {
      const stat = fs.statfsSync(root);
      const blockSize = Number(stat.bsize);
      const total = blockSize * Number(stat.blocks);
      const free = blockSize * Number(stat.bavail);
      if (!Number.isFinite(total) || total <= 0) continue;
      out.push({ root, total, free, used: total - free });
    } catch {
      /* no volume at this letter */
    }
  }
  return out;
}

export const catalogIds = () => CATALOG.map((entry) => entry.id);
export const hasTarget = (id) => byId.has(id);
