import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  captureFileIdentity,
  revalidateTargetForRecycle,
  validateCleanupPath,
} from './path-guard.js';

const DAY_MS = 24 * 60 * 60 * 1000;

async function measureEntryBytes(targetPath, maxEntries = 25_000) {
  try {
    const lstat = await fsp.lstat(targetPath);
    if (lstat.isSymbolicLink()) return { bytes: 0, files: 0 };
    if (lstat.isFile()) return { bytes: lstat.size, files: 1 };
    if (!lstat.isDirectory()) return { bytes: 0, files: 0 };
  } catch {
    return { bytes: 0, files: 0 };
  }

  let bytes = 0;
  let files = 0;
  let seen = 0;
  const stack = [targetPath];
  while (stack.length > 0 && seen < maxEntries) {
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
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          try {
            const st = await fsp.stat(full);
            bytes += st.size;
            files += 1;
          } catch {
            // locked or vanished
          }
        }
      }
    } catch {
      // ignore
    }
  }
  return { bytes, files };
}

/**
 * Send one or more existing files/directories to the Windows Recycle Bin
 * using .NET Microsoft.VisualBasic.FileIO.FileSystem via PowerShell.
 * Re-checks ReparsePoint on target and ancestor folders immediately before deletion.
 */
export async function sendPathsToWindowsRecycleBin(targets) {
  if (targets.length === 0) return [];

  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
$raw = [Console]::In.ReadToEnd()
$items = $raw | ConvertFrom-Json
if ($items -is [string]) { $items = @($items) }
$results = @()
function Test-HasReparseAncestor([string]$targetPath) {
  $curr = $targetPath
  while ($curr -and $curr.Length -gt 3) {
    if (-not (Test-Path -LiteralPath $curr)) { return $true }
    $it = Get-Item -LiteralPath $curr -Force
    if ($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $true }
    $parent = Split-Path -Path $curr -Parent
    if (-not $parent -or $parent -eq $curr) { break }
    $curr = $parent
  }
  return $false
}
foreach ($p in $items) {
  try {
    if (-not (Test-Path -LiteralPath $p)) {
      $results += [pscustomobject]@{ path = $p; ok = $false; error = 'Path not found' }
      continue
    }
    if (Test-HasReparseAncestor $p) {
      $results += [pscustomobject]@{ path = $p; ok = $false; error = 'Blocked symlink or NTFS junction' }
      continue
    }
    if (Test-Path -LiteralPath $p -PathType Container) {
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(
        $p,
        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin
      )
    } else {
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(
        $p,
        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin
      )
    }
    $results += [pscustomobject]@{ path = $p; ok = $true; error = $null }
  } catch {
    $results += [pscustomobject]@{ path = $p; ok = $false; error = $_.Exception.Message }
  }
}
$results | ConvertTo-Json -Depth 3 -Compress
`;

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { maxBuffer: 10 * 1024 * 1024, timeout: 120_000 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        try {
          const text = stdout.trim();
          if (!text) {
            resolve([]);
            return;
          }
          const parsed = JSON.parse(text);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          resolve(
            list.map((r) => ({
              path: r.path,
              ok: Boolean(r.ok),
              error: r.error ?? undefined,
            })),
          );
        } catch (parseErr) {
          reject(new Error(`Failed to parse Recycle Bin response: ${String(parseErr)}`));
        }
      },
    );
    child.stdin?.write(JSON.stringify(targets));
    child.stdin?.end();
  });
}

async function collectContentsChildren(dirPath, minAgeDays, options = {}, maxBatch = 300) {
  const cutoff = minAgeDays > 0 ? Date.now() - minAgeDays * DAY_MS : undefined;
  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (out.length >= maxBatch) break;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    const guard = validateCleanupPath(full, options);
    if (!guard.allowed) continue;

    if (cutoff !== undefined) {
      try {
        const st = await fsp.stat(full);
        if (st.mtimeMs > cutoff) continue;
      } catch {
        continue;
      }
    }
    out.push(guard.normalized);
  }
  return out;
}

/**
 * Safely move approved cleanup items into the Windows Recycle Bin.
 * Revalidates paths, junctions/symlinks, and file identity immediately before each move.
 */
export async function moveToRecycleBin(requests, options = {}) {
  const recycleFn = options.recycleFn ?? sendPathsToWindowsRecycleBin;
  const outcomes = [];

  for (const req of requests) {
    const initialCheck = await revalidateTargetForRecycle(req.path, req.expectedIdentity ?? null, options);
    if (!initialCheck.ok) {
      outcomes.push({
        path: initialCheck.normalized || req.path,
        ok: false,
        bytesReclaimed: 0,
        itemsMoved: 0,
        failed: 1,
        error: initialCheck.reason,
      });
      continue;
    }

    const mode = req.mode ?? 'entry';
    let concreteTargets = [];
    if (mode === 'contents') {
      if (initialCheck.identity.kind === 'dir') {
        concreteTargets = await collectContentsChildren(initialCheck.normalized, req.minAgeDays ?? 0, options);
        if (concreteTargets.length === 0) {
          outcomes.push({
            path: initialCheck.normalized,
            ok: true,
            bytesReclaimed: 0,
            itemsMoved: 0,
            failed: 0,
          });
          continue;
        }
      } else {
        concreteTargets = [initialCheck.normalized];
      }
    } else {
      concreteTargets = [initialCheck.normalized];
    }

    // Snapshot file identities and byte sizes before moving
    const snapshots = new Map();
    for (const t of concreteTargets) {
      const identity =
        mode === 'entry' && t === initialCheck.normalized && req.expectedIdentity
          ? req.expectedIdentity
          : await captureFileIdentity(t);
      const size = await measureEntryBytes(t);
      snapshots.set(t, { identity, size });
    }

    try {
      const CHUNK = 50;
      let bytesReclaimed = 0;
      let itemsMoved = 0;
      let failed = 0;
      let firstError;

      for (let i = 0; i < concreteTargets.length; i += CHUNK) {
        const candidateBatch = concreteTargets.slice(i, i + CHUNK);
        const verifiedBatch = [];

        // Immediate pre-move revalidation of path guard, junctions, and file identity
        for (const t of candidateBatch) {
          const snap = snapshots.get(t);
          const recheck = await revalidateTargetForRecycle(t, snap?.identity ?? null, options);
          if (!recheck.ok) {
            failed += 1;
            if (!firstError) firstError = recheck.reason;
            continue;
          }
          verifiedBatch.push(recheck.normalized);
        }

        if (verifiedBatch.length === 0) continue;

        const batchResults = await recycleFn(verifiedBatch);
        for (const r of batchResults) {
          if (r.ok) {
            const snap = snapshots.get(r.path);
            bytesReclaimed += snap?.size.bytes ?? 0;
            itemsMoved += Math.max(1, snap?.size.files ?? 1);
          } else {
            failed += 1;
            if (!firstError && r.error) firstError = r.error;
          }
        }
      }

      outcomes.push({
        path: initialCheck.normalized,
        ok: failed === 0 || itemsMoved > 0,
        bytesReclaimed,
        itemsMoved,
        failed,
        error: failed > 0 ? firstError : undefined,
      });
    } catch (err) {
      outcomes.push({
        path: initialCheck.normalized,
        ok: false,
        bytesReclaimed: 0,
        itemsMoved: 0,
        failed: concreteTargets.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return outcomes;
}
