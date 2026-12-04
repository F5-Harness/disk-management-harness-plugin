import fsp from 'node:fs/promises';
import path from 'node:path';
import { validateScanPath } from './path-guard.js';

const SKIP_DIR_NAMES = new Set([
  '$recycle.bin',
  'system volume information',
  '$windows.~bt',
  '$windows.~ws',
]);

async function measureSubtree(dirPath, budget, extMap, largestFiles, topFilesLimit, onTick, signal) {
  let bytes = 0;
  let files = 0;
  const stack = [dirPath];

  while (stack.length > 0) {
    signal?.throwIfAborted();
    if (budget.remaining <= 0) return { bytes, files, truncated: true };
    const current = stack.pop();
    let handle;
    try {
      handle = await fsp.opendir(current);
    } catch {
      continue;
    }

    try {
      for await (const entry of handle) {
        signal?.throwIfAborted();
        budget.remaining -= 1;
        if (budget.remaining <= 0) return { bytes, files, truncated: true };
        if (entry.isSymbolicLink()) continue;

        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue;
          budget.totalDirs += 1;
          stack.push(full);
        } else if (entry.isFile()) {
          try {
            const st = await fsp.stat(full);
            bytes += st.size;
            files += 1;

            const ext = (path.extname(entry.name).toLowerCase() || '(no-ext)').slice(0, 20);
            const prev = extMap.get(ext);
            if (prev) {
              prev.bytes += st.size;
              prev.files += 1;
            } else {
              extMap.set(ext, { bytes: st.size, files: 1 });
            }

            if (st.size > 0) {
              if (largestFiles.length < topFilesLimit) {
                largestFiles.push({ path: full, name: entry.name, bytes: st.size, mtimeMs: st.mtimeMs, ext });
                if (largestFiles.length === topFilesLimit) largestFiles.sort((a, b) => b.bytes - a.bytes);
              } else if (st.size > largestFiles[largestFiles.length - 1].bytes) {
                largestFiles[largestFiles.length - 1] = {
                  path: full,
                  name: entry.name,
                  bytes: st.size,
                  mtimeMs: st.mtimeMs,
                  ext,
                };
                largestFiles.sort((a, b) => b.bytes - a.bytes);
              }
            }
            onTick(st.size, current);
          } catch {
            // locked or disappeared
          }
        }
      }
    } catch {
      signal?.throwIfAborted();
      // unreadable directory
    }
  }

  return { bytes, files, truncated: false };
}

export async function scanDirectoryTree(rawRoot, options = {}) {
  const startedAt = Date.now();
  const check = validateScanPath(rawRoot);
  if (!check.allowed) {
    throw new Error(check.reason ?? 'Invalid scan path.');
  }

  const root = check.normalized;
  const maxEntries = Math.max(2000, Math.min(options.maxEntries ?? 60_000, 250_000));
  const topFilesLimit = Math.max(10, Math.min(options.topFiles ?? 40, 100));

  const signal = options.signal;
  signal?.throwIfAborted();
  const budget = { remaining: maxEntries, totalDirs: 0 };
  const extMap = new Map();
  const largestFiles = [];
  const children = [];

  let totalBytes = 0;
  let totalFiles = 0;
  let truncated = false;
  let scannedEntries = 0;
  let lastProgressAt = 0;

  const onTick = (addedBytes, currentPath) => {
    scannedEntries += 1;
    if (options.onProgress && Date.now() - lastProgressAt > 250) {
      lastProgressAt = Date.now();
      options.onProgress({ scannedEntries, scannedBytes: totalBytes + addedBytes, currentPath });
    }
  };

  let topEntries;
  try {
    topEntries = await fsp.readdir(root, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Cannot read directory ${root}: ${err instanceof Error ? err.message : String(err)}`);
  }

  for (const entry of topEntries) {
    signal?.throwIfAborted();
    if (budget.remaining <= 0) {
      truncated = true;
      break;
    }
    if (entry.isSymbolicLink()) continue;
    const full = path.join(root, entry.name);

    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue;
      budget.totalDirs += 1;
      const sub = await measureSubtree(full, budget, extMap, largestFiles, topFilesLimit, onTick, signal);
      totalBytes += sub.bytes;
      totalFiles += sub.files;
      if (sub.truncated) truncated = true;
      children.push({ name: entry.name, path: full, bytes: sub.bytes, files: sub.files, kind: 'dir', share: 0 });
    } else if (entry.isFile()) {
      budget.remaining -= 1;
      try {
        const st = await fsp.stat(full);
        totalBytes += st.size;
        totalFiles += 1;
        const ext = (path.extname(entry.name).toLowerCase() || '(no-ext)').slice(0, 20);
        const prev = extMap.get(ext);
        if (prev) {
          prev.bytes += st.size;
          prev.files += 1;
        } else {
          extMap.set(ext, { bytes: st.size, files: 1 });
        }
        largestFiles.push({ path: full, name: entry.name, bytes: st.size, mtimeMs: st.mtimeMs, ext });
        children.push({ name: entry.name, path: full, bytes: st.size, files: 1, kind: 'file', share: 0 });
      } catch {
        // locked file
      }
    }
  }

  largestFiles.sort((a, b) => b.bytes - a.bytes);
  const topFiles = largestFiles.slice(0, topFilesLimit);

  children.sort((a, b) => b.bytes - a.bytes);
  for (const child of children) {
    child.share = totalBytes > 0 ? child.bytes / totalBytes : 0;
  }

  const extensions = [...extMap.entries()]
    .map(([ext, v]) => ({ ext, bytes: v.bytes, files: v.files, share: totalBytes > 0 ? v.bytes / totalBytes : 0 }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 12);

  return {
    root,
    totalBytes,
    totalFiles,
    totalDirs: budget.totalDirs,
    truncated,
    durationMs: Date.now() - startedAt,
    children: children.slice(0, 80),
    largestFiles: topFiles,
    extensions,
  };
}
