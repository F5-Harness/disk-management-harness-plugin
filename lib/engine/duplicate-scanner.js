import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { validateScanPath } from './path-guard.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '$recycle.bin',
  'system volume information',
  'windows',
]);

async function computePartialHash(filePath, size, signal) {
  const SAMPLE = 16 * 1024;
  signal?.throwIfAborted();
  const fh = await fsp.open(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const headLen = Math.min(SAMPLE, size);
    const headBuf = Buffer.allocUnsafe(headLen);
    await fh.read(headBuf, 0, headLen, 0);
    signal?.throwIfAborted();
    hash.update(headBuf);

    if (size > SAMPLE * 2) {
      const tailBuf = Buffer.allocUnsafe(SAMPLE);
      await fh.read(tailBuf, 0, SAMPLE, size - SAMPLE);
      hash.update(tailBuf);
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

async function computeFullSha256(filePath, signal) {
  signal?.throwIfAborted();
  const fh = await fsp.open(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pos = 0;
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

export async function scanDuplicates(rawRoot, options = {}) {
  const startedAt = Date.now();
  const check = validateScanPath(rawRoot);
  if (!check.allowed) {
    throw new Error(check.reason ?? 'Invalid duplicate scan path.');
  }

  const root = check.normalized;
  const signal = options.signal;
  signal?.throwIfAborted();
  const minSizeBytes = Math.max(1024, options.minSizeBytes ?? 1024 * 1024);
  const maxFiles = Math.max(1000, Math.min(options.maxFiles ?? 50_000, 150_000));

  const bySize = new Map();
  let scannedFiles = 0;
  let truncated = false;
  const stack = [root];

  while (stack.length > 0) {
    signal?.throwIfAborted();
    if (scannedFiles >= maxFiles) {
      truncated = true;
      break;
    }
    const dir = stack.pop();
    let handle;
    try {
      handle = await fsp.opendir(dir);
    } catch {
      continue;
    }
    try {
      for await (const entry of handle) {
        signal?.throwIfAborted();
        if (scannedFiles >= maxFiles) {
          truncated = true;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
          stack.push(full);
        } else if (entry.isFile()) {
          scannedFiles += 1;
          try {
            const st = await fsp.stat(full);
            if (st.size < minSizeBytes) continue;
            const list = bySize.get(st.size);
            const item = { path: full, name: entry.name, mtimeMs: st.mtimeMs };
            if (list) list.push(item);
            else bySize.set(st.size, [item]);
          } catch {
            // inaccessible
          }
        }
      }
    } catch {
      signal?.throwIfAborted();
    }
  }

  const sizeCandidates = [...bySize.entries()].filter(([, list]) => list.length >= 2);
  options.onProgress?.({ stage: 'partial-hash', scannedFiles, groupsFound: sizeCandidates.length });

  const byPartial = new Map();
  for (const [size, files] of sizeCandidates) {
    for (const f of files) {
      signal?.throwIfAborted();
      try {
        const ph = `${size}:${await computePartialHash(f.path, size, signal)}`;
        const bucket = byPartial.get(ph);
        if (bucket) bucket.files.push(f);
        else byPartial.set(ph, { size, files: [f] });
      } catch {
        signal?.throwIfAborted();
      }
    }
  }

  const partialCandidates = [...byPartial.values()].filter((g) => g.files.length >= 2);
  options.onProgress?.({ stage: 'full-sha256', scannedFiles, groupsFound: partialCandidates.length });

  const duplicateGroups = [];
  for (const group of partialCandidates) {
    const byFull = new Map();
    for (const f of group.files) {
      signal?.throwIfAborted();
      try {
        const fullHash = await computeFullSha256(f.path, signal);
        const list = byFull.get(fullHash);
        if (list) list.push(f);
        else byFull.set(fullHash, [f]);
      } catch {
        signal?.throwIfAborted();
      }
    }

    for (const [hash, matched] of byFull.entries()) {
      if (matched.length < 2) continue;
      matched.sort((a, b) => b.mtimeMs - a.mtimeMs);
      duplicateGroups.push({
        hash,
        size: group.size,
        wastedBytes: group.size * (matched.length - 1),
        files: matched.map((item, idx) => ({ ...item, recommendedKeep: idx === 0 })),
      });
    }
  }

  duplicateGroups.sort((a, b) => b.wastedBytes - a.wastedBytes);
  const totalWastedBytes = duplicateGroups.reduce((sum, g) => sum + g.wastedBytes, 0);

  return {
    root,
    minSizeBytes,
    scannedFiles,
    candidateGroups: sizeCandidates.length,
    totalGroupCount: duplicateGroups.length,
    duplicateGroups: duplicateGroups.slice(0, 120),
    totalWastedBytes,
    truncated,
    durationMs: Date.now() - startedAt,
  };
}
