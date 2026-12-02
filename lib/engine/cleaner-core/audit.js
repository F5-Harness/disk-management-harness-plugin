import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appVersionDirs, drives, measurePath, scan } from './catalog.js';
import { buildPlan } from './plan.js';

const MB = 1024 * 1024;
const PAYLOAD_FLOOR = 50 * MB;
const PAYLOAD_NAME = /(setup|installer|-upd-|\.msix$|\.nupkg$|\.msi$)/i;
const CACHE_TTL = 600_000;
const AREA_PATHS = 8;

let cached;
let cachedAt = 0;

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

const sizeOfFile = (p) => {
  try {
    const stat = fs.statSync(p);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
};

const listDir = (parent) => {
  try {
    return fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return [];
  }
};

const bigPayload = (name, abs) => {
  if (!PAYLOAD_NAME.test(name)) return false;
  try {
    const stat = fs.statSync(abs);
    return stat.isFile() && stat.size >= PAYLOAD_FLOOR;
  } catch {
    return false;
  }
};

const updatePayloads = (envMap) => {
  const out = [];
  const local = getEnv(envMap, 'LOCALAPPDATA');
  const roaming = getEnv(envMap, 'APPDATA');
  const roots = [local ? path.join(local, 'Temp') : undefined, local, roaming].filter(Boolean);
  for (const root of roots) {
    if (!isDir(root)) continue;
    for (const entry of listDir(root)) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(root, entry.name);
      if (entry.isFile()) {
        if (bigPayload(entry.name, abs)) out.push(abs);
        continue;
      }
      for (const inner of listDir(abs)) {
        if (!inner.isFile() || inner.isSymbolicLink()) continue;
        const file = path.join(abs, inner.name);
        if (bigPayload(inner.name, file)) out.push(file);
      }
    }
  }
  return out;
};

const virtualDisks = (root) => {
  if (!isDir(root)) return [];
  const out = [];
  for (const entry of listDir(root)) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const distro = path.join(root, entry.name);
    for (const item of listDir(distro)) {
      if (item.isFile() && item.name.toLowerCase().endsWith('.vhdx')) out.push(path.join(distro, item.name));
    }
  }
  return out;
};

const buildAreas = (envMap = process.env) => {
  const home = getEnv(envMap, 'USERPROFILE') ?? os.homedir();
  const local = getEnv(envMap, 'LOCALAPPDATA') ?? '';
  const systemDrive = getEnv(envMap, 'SystemDrive') ?? 'C:';

  return [
    {
      id: 'wsl',
      group: 'system',
      label: 'WSL distros (ext4.vhdx)',
      why: 'Virtual disks grow but never shrink on their own; compacting one is a separate, deliberate operation.',
      paths: () => virtualDisks(path.join(local, 'wsl')),
    },
    {
      id: 'winsxs',
      group: 'system',
      label: 'Windows component store (WinSxS)',
      why: 'Holds rollback copies of system components. Only DISM can service it, and it needs an elevated prompt.',
      paths: () => [path.join(systemDrive + path.sep, 'Windows', 'WinSxS')],
    },
    {
      id: 'system-files',
      group: 'system',
      label: 'Hibernation and page files',
      why: 'Reserved by Windows at boot. Turned off through system settings, never by deleting the file.',
      files: () => ['hiberfil.sys', 'pagefile.sys', 'swapfile.sys'].map((name) => path.join(systemDrive + path.sep, name)),
    },
    {
      id: 'programs',
      group: 'app',
      label: 'Installed programs (user scope)',
      why: 'Actual applications under your profile. Uninstall them, do not delete the folder.',
      paths: () => [path.join(local, 'Programs')],
    },
    {
      id: 'program-files',
      group: 'app',
      label: 'Installed programs (machine scope)',
      why: 'Machine-wide applications. Uninstall through Settings.',
      paths: () => [
        path.join(systemDrive + path.sep, 'Program Files'),
        path.join(systemDrive + path.sep, 'Program Files (x86)'),
      ],
    },
    {
      id: 'old-versions',
      group: 'app',
      label: 'Superseded app versions',
      why: 'An installer kept the previous build beside the current one for rollback. Safe to inspect and delete deliberately.',
      paths: () => appVersionDirs(envMap),
    },
    {
      id: 'update-payloads',
      group: 'app',
      label: 'Downloaded update packages',
      why: 'Installer executables an updater left in Temp or its own folder after applying.',
      files: () => updatePayloads(envMap),
    },
    {
      id: 'downloads',
      group: 'personal',
      label: 'Downloads',
      why: 'Your own files. Only you can decide what is finished with.',
      paths: () => [path.join(home, 'Downloads')],
    },
    {
      id: 'documents',
      group: 'personal',
      label: 'Documents',
      why: 'Your own files.',
      paths: () => [path.join(home, 'Documents')],
    },
    {
      id: 'pictures',
      group: 'personal',
      label: 'Pictures',
      why: 'Your own files.',
      paths: () => [path.join(home, 'Pictures')],
    },
    {
      id: 'videos',
      group: 'personal',
      label: 'Videos',
      why: 'Your own files.',
      paths: () => [path.join(home, 'Videos')],
    },
    {
      id: 'desktop',
      group: 'personal',
      label: 'Desktop',
      why: 'Your own files.',
      paths: () => [path.join(home, 'Desktop')],
    },
  ];
};

async function measureArea(area) {
  let bytes = 0;
  let files = 0;
  const paths = [];

  for (const file of area.files?.() ?? []) {
    const size = sizeOfFile(file);
    if (size <= 0) continue;
    bytes += size;
    files += 1;
    paths.push(file);
  }
  for (const abs of area.paths?.() ?? []) {
    const found = isDir(abs) ? await measurePath(abs) : { bytes: sizeOfFile(abs), files: 1 };
    if (found.bytes <= 0 && found.files <= 0) continue;
    bytes += found.bytes;
    files += found.files;
    paths.push(abs);
  }

  if (paths.length === 0) return null;
  return {
    id: area.id,
    group: area.group,
    label: area.label,
    why: area.why,
    bytes,
    files,
    first: paths[0],
    paths: paths.slice(0, AREA_PATHS),
    pathCount: paths.length,
  };
}

async function largestAppDirs(envMap = process.env) {
  const out = [];
  for (const [root, label] of [
    [getEnv(envMap, 'LOCALAPPDATA'), 'local'],
    [getEnv(envMap, 'APPDATA'), 'roaming'],
  ]) {
    if (root === undefined || !isDir(root)) continue;
    const entries = listDir(root);
    const found = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .map(async (entry) => {
          const abs = path.join(root, entry.name);
          const measured = await measurePath(abs);
          return { scope: label, name: entry.name, bytes: measured.bytes, files: measured.files, first: abs };
        }),
    );
    for (const item of found) {
      if (item.bytes >= 100 * MB) out.push(item);
    }
  }
  return out.sort((a, b) => b.bytes - a.bytes).slice(0, 10);
}

export function invalidateAudit() {
  cached = undefined;
  cachedAt = 0;
}

export async function audit(options = {}) {
  const force = options.force === true;
  const envMap = options.env ?? process.env;
  const useCache = options.env === undefined;
  if (useCache && !force && cached !== undefined && Date.now() - cachedAt < CACHE_TTL) {
    return { ...cached, cached: true };
  }
  const driveList = options.drivesProvider ? options.drivesProvider() : drives();
  const [areas, largestApps, reclaimable] = await Promise.all([
    Promise.all(buildAreas(envMap).map(measureArea)),
    largestAppDirs(envMap),
    scan(undefined, undefined, { env: envMap, ...options }),
  ]);
  const measured = areas.filter(Boolean).sort((a, b) => b.bytes - a.bytes);
  const plan = buildPlan({
    areas: measured,
    largestApps,
    reclaimable,
    driveInfo: driveList,
    systemDrive: getEnv(envMap, 'SystemDrive') ?? 'C:',
  });
  const result = { areas: measured, largestApps, plan };
  if (useCache) {
    cached = result;
    cachedAt = Date.now();
  }
  return { ...result, cached: false };
}

export function areaPaths(id, envMap = process.env) {
  const area = buildAreas(envMap).find((entry) => entry.id === id);
  if (area === undefined) return [];
  const out = [];
  for (const abs of [...(area.files?.() ?? []), ...(area.paths?.() ?? [])]) {
    try {
      fs.statSync(abs);
      out.push(abs);
    } catch {
      /* not present */
    }
  }
  return out;
}
