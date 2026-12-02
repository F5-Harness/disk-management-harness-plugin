import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getProtectedRoots } from './state-paths.js';

const PROTECTED_ROOT_SEGMENTS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'system volume information',
  '$recycle.bin',
  '$windows.~bt',
  '$windows.~ws',
  'recovery',
  'boot',
  'efi',
  'perflogs',
  'msocache',
]);

const PROTECTED_SUBPATHS = [
  'programdata\\microsoft\\windows',
  'programdata\\microsoft\\windows defender',
  'programdata\\microsoft\\crypto',
  'programdata\\package cache',
];

export function normalizeWin(p) {
  return path.resolve(p).replace(/\//g, '\\').replace(/\\+$/, '');
}

function isDriveRoot(norm) {
  return /^[a-zA-Z]:$/.test(norm) || /^[a-zA-Z]:\\$/.test(norm);
}

function isInsideRoot(candidateLower, rootLower) {
  if (!rootLower) return false;
  return candidateLower === rootLower || candidateLower.startsWith(`${rootLower}\\`);
}

function isUnderOrEnclosesRoot(candidateLower, rootLower) {
  if (!rootLower) return false;
  return isInsideRoot(candidateLower, rootLower) || rootLower.startsWith(`${candidateLower}\\`);
}

function validatePathStringsOnly(normalized, protectedRoots = [], { allowEnclosing = false } = {}) {
  const lower = normalized.toLowerCase();
  if (isDriveRoot(normalized)) {
    return { allowed: false, normalized, reason: 'Drive root cannot be targeted for cleanup.' };
  }
  if (normalized.startsWith('\\\\')) {
    return { allowed: false, normalized, reason: 'UNC network paths and raw device paths are blocked.' };
  }

  const withoutDrive = lower.replace(/^[a-z]:\\/, '');
  const firstSegment = withoutDrive.split('\\')[0] ?? '';

  if (firstSegment === 'windows') {
    const allowedWin =
      withoutDrive === 'windows\\temp' ||
      withoutDrive.startsWith('windows\\temp\\') ||
      withoutDrive.startsWith('windows\\softwaredistribution\\download\\');
    if (!allowedWin) {
      return { allowed: false, normalized, reason: 'Protected Windows OS path.' };
    }
  } else if (PROTECTED_ROOT_SEGMENTS.has(firstSegment)) {
    return { allowed: false, normalized, reason: `Protected system directory "${firstSegment}".` };
  }

  for (const sub of PROTECTED_SUBPATHS) {
    if (withoutDrive === sub || withoutDrive.startsWith(`${sub}\\`)) {
      return { allowed: false, normalized, reason: `Protected system subpath "${sub}".` };
    }
  }

  for (const root of protectedRoots) {
    const rootLower = normalizeWin(root).toLowerCase();
    const blocked = allowEnclosing ? isInsideRoot(lower, rootLower) : isUnderOrEnclosesRoot(lower, rootLower);
    if (blocked) {
      return { allowed: false, normalized, reason: 'Protected plugin, data, or host root cannot be modified.' };
    }
  }

  return { allowed: true, normalized };
}

function isHomeOrUsers(norm, homes) {
  const lower = norm.toLowerCase();
  for (const homeNorm of homes) {
    const usersDir = path.dirname(homeNorm).toLowerCase();
    if (lower === homeNorm || lower === usersDir) return true;
  }
  return false;
}

/**
 * Walk every existing ancestor prefix from the volume root down to `normalized`,
 * rejecting any symlink / NTFS junction along the chain and validating realpath targets.
 */
function checkAncestorReparseAndRealpath(normalized, protectedRoots, homes) {
  const parsed = path.parse(normalized);
  if (!parsed.root) return null;

  const rest = normalized.slice(parsed.root.length).split('\\').filter(Boolean);
  let cursor = parsed.root;

  for (let i = 0; i < rest.length; i += 1) {
    const seg = rest[i];
    const isTarget = i === rest.length - 1;
    cursor = path.join(cursor, seg);
    let lstat;
    try {
      lstat = fs.lstatSync(cursor);
    } catch {
      break;
    }
    if (lstat.isSymbolicLink()) {
      return {
        allowed: false,
        normalized,
        reason: `Symbolic link or NTFS junction blocked at "${cursor}".`,
      };
    }
    try {
      const real = normalizeWin(fs.realpathSync.native(cursor));
      if (real.toLowerCase() !== normalizeWin(cursor).toLowerCase()) {
        if (isTarget && isHomeOrUsers(real, homes)) {
          return { allowed: false, normalized, reason: 'User home root and Users root cannot be deleted.' };
        }
        // An ancestor may legitimately enclose protected siblings (e.g. C:\Users\Administrator
        // encloses both AppData\Local\Temp and AppData\Roaming\@deepseek-ai), whereas the target
        // itself must never equal, enter, or enclose a protected root.
        const realCheck = validatePathStringsOnly(real, protectedRoots, { allowEnclosing: !isTarget });
        if (!realCheck.allowed) {
          return {
            allowed: false,
            normalized,
            reason: `Resolved real path (${real}) enters protected location: ${realCheck.reason}`,
          };
        }
      }
    } catch {
      // Ignore realpath failure on inaccessible segment; lstat already ran.
    }
  }

  return null;
}

/**
 * Validate whether a file or directory path is safe to include in a cleanup
 * proposal or move to the Windows Recycle Bin.
 */
export function validateCleanupPath(rawPath, options = {}) {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.trim() === '') {
    return { allowed: false, normalized: '', reason: 'Empty path.' };
  }

  const normalized = normalizeWin(rawPath);
  const envMap = options.env ?? process.env;
  const protectedRoots = options.protectedRoots ?? getProtectedRoots(options);

  const stringCheck = validatePathStringsOnly(normalized, protectedRoots);
  if (!stringCheck.allowed) return stringCheck;

  const homes = new Set(
    [os.homedir(), envMap.USERPROFILE, envMap.HOME]
      .filter((v) => typeof v === 'string' && v.trim() !== '')
      .map((v) => normalizeWin(v).toLowerCase()),
  );

  if (isHomeOrUsers(normalized, homes)) {
    return { allowed: false, normalized, reason: 'User home root and Users root cannot be deleted.' };
  }

  const reparseFailure = checkAncestorReparseAndRealpath(normalized, protectedRoots, homes);
  if (reparseFailure) return reparseFailure;

  return { allowed: true, normalized };
}

/**
 * Validate whether a path is safe for read-only scanning.
 */
export function validateScanPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.trim() === '') {
    return { allowed: false, normalized: '', reason: 'Empty scan path.' };
  }
  const trimmed = rawPath.trim();
  const normalized = /^[a-zA-Z]:\\?$/.test(trimmed)
    ? `${trimmed[0].toUpperCase()}:\\`
    : path.resolve(trimmed);

  if (normalized.startsWith('\\\\?\\') || normalized.startsWith('\\\\.\\')) {
    return { allowed: false, normalized, reason: 'Raw device paths are not supported.' };
  }
  if (!fs.existsSync(normalized)) {
    return { allowed: false, normalized, reason: `Path does not exist: ${normalized}` };
  }
  return { allowed: true, normalized };
}

/**
 * Capture file/directory identity (dev, ino, kind, birthtimeMs) using lstat(bigint).
 * Returns null if missing or a symlink/junction.
 */
export async function captureFileIdentity(targetPath) {
  try {
    const st = await fsp.lstat(targetPath, { bigint: true });
    if (st.isSymbolicLink()) return null;
    const kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    if (kind === 'other') return null;
    return {
      dev: st.dev.toString(),
      ino: st.ino.toString(),
      kind,
      birthtimeMs: Number(st.birthtimeMs),
    };
  } catch {
    return null;
  }
}

/**
 * Revalidate path guard, symlink/junction absence, and file identity immediately before a Recycle Bin move.
 */
export async function revalidateTargetForRecycle(targetPath, expectedIdentity = null, options = {}) {
  const guard = validateCleanupPath(targetPath, options);
  if (!guard.allowed) {
    return { ok: false, normalized: guard.normalized || targetPath, reason: guard.reason ?? 'Blocked by Path Guard.' };
  }

  let st;
  try {
    st = await fsp.lstat(guard.normalized, { bigint: true });
  } catch {
    return { ok: false, normalized: guard.normalized, reason: 'Target no longer exists.' };
  }

  if (st.isSymbolicLink()) {
    return { ok: false, normalized: guard.normalized, reason: 'Target became a symbolic link or NTFS junction.' };
  }

  const kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
  if (kind === 'other') {
    return { ok: false, normalized: guard.normalized, reason: 'Unsupported filesystem entry type.' };
  }

  const current = {
    dev: st.dev.toString(),
    ino: st.ino.toString(),
    kind,
    birthtimeMs: Number(st.birthtimeMs),
  };

  if (expectedIdentity) {
    if (
      current.dev !== expectedIdentity.dev ||
      current.ino !== expectedIdentity.ino ||
      current.kind !== expectedIdentity.kind ||
      (expectedIdentity.kind === 'file' &&
        typeof expectedIdentity.birthtimeMs === 'number' &&
        Math.abs(current.birthtimeMs - expectedIdentity.birthtimeMs) >= 1)
    ) {
      return {
        ok: false,
        normalized: guard.normalized,
        reason: 'File identity changed since proposal/inspection (TOCTOU guard).',
      };
    }
  }

  return { ok: true, normalized: guard.normalized, identity: current };
}
