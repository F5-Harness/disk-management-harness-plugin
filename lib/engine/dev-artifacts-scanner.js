import fsp from 'node:fs/promises';
import path from 'node:path';
import { validateScanPath } from './path-guard.js';

const ARTIFACT_RULES = {
  node_modules: {
    kind: 'node_modules',
    rebuildHint: 'Restore with `pnpm install` or `npm install`.',
    verifyParent: ['package.json'],
  },
  '.venv': {
    kind: 'python_venv',
    rebuildHint: 'Restore with `python -m venv .venv` or `uv sync`.',
  },
  venv: {
    kind: 'python_venv',
    rebuildHint: 'Restore with `python -m venv venv` and reinstall requirements.',
    verifyParent: ['pyproject.toml', 'requirements.txt', 'setup.py'],
  },
  target: {
    kind: 'rust_target',
    rebuildHint: 'Restore with `cargo build` or `mvn compile`.',
    verifyParent: ['Cargo.toml', 'pom.xml'],
  },
  dist: {
    kind: 'build_output',
    rebuildHint: 'Rebuild via project build script (`pnpm build` / `npm run build`).',
    verifyParent: ['package.json', 'tsconfig.json', 'vite.config.ts', 'vite.config.js'],
  },
  build: {
    kind: 'build_output',
    rebuildHint: 'Rebuild via project build script.',
    verifyParent: ['package.json', 'build.gradle', 'build.gradle.kts', 'CMakeLists.txt'],
  },
  '.next': {
    kind: 'build_output',
    rebuildHint: 'Rebuild with `next build` or `next dev`.',
    verifyParent: ['package.json'],
  },
  '.nuxt': {
    kind: 'build_output',
    rebuildHint: 'Rebuild with `nuxt prepare` / `nuxt build`.',
    verifyParent: ['package.json'],
  },
  '.turbo': {
    kind: 'cache_dir',
    rebuildHint: 'Regenerated automatically by Turborepo.',
  },
  __pycache__: {
    kind: 'cache_dir',
    rebuildHint: 'Regenerated automatically by Python.',
  },
};

const SKIP_TRAVERSE = new Set(['.git', '$recycle.bin', 'system volume information', 'windows']);

async function hasAnyParentMarker(parentDir, markers) {
  if (!markers || markers.length === 0) return true;
  for (const m of markers) {
    try {
      await fsp.access(path.join(parentDir, m));
      return true;
    } catch {
      // check next
    }
  }
  return false;
}

async function measureArtifactDir(abs, maxEntries = 30_000, signal) {
  let bytes = 0;
  let files = 0;
  let seen = 0;
  const stack = [abs];
  while (stack.length > 0 && seen < maxEntries) {
    signal?.throwIfAborted();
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
        seen += 1;
        if (seen >= maxEntries) break;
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
            // ignore
          }
        }
      }
    } catch {
      signal?.throwIfAborted();
    }
  }
  return { bytes, files };
}

export async function scanDevArtifacts(rawRoot, options = {}) {
  const startedAt = Date.now();
  const check = validateScanPath(rawRoot);
  if (!check.allowed) {
    throw new Error(check.reason ?? 'Invalid dev artifacts scan path.');
  }

  const root = check.normalized;
  const signal = options.signal;
  signal?.throwIfAborted();
  const maxDepth = Math.max(1, Math.min(options.maxDepth ?? 6, 10));
  const minBytes = Math.max(0, options.minBytes ?? 512 * 1024);
  const artifacts = [];
  let truncated = false;
  let dirsVisited = 0;
  const MAX_DIRS = 12_000;

  const queue = [{ dir: root, depth: 0 }];

  while (queue.length > 0) {
    signal?.throwIfAborted();
    if (dirsVisited >= MAX_DIRS) {
      truncated = true;
      break;
    }
    const { dir, depth } = queue.shift();
    dirsVisited += 1;

    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      signal?.throwIfAborted();
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (SKIP_TRAVERSE.has(lower)) continue;

      const full = path.join(dir, entry.name);
      const rule = ARTIFACT_RULES[lower];

      if (rule && (await hasAnyParentMarker(dir, rule.verifyParent))) {
        const measured = await measureArtifactDir(full, undefined, signal);
        if (measured.bytes >= minBytes) {
          let mtimeMs = Date.now();
          try {
            const parentStat = await fsp.stat(dir);
            mtimeMs = parentStat.mtimeMs;
          } catch {
            // fallback
          }
          const staleDays = Math.max(0, Math.floor((Date.now() - mtimeMs) / (24 * 60 * 60 * 1000)));
          artifacts.push({
            path: full,
            projectName: path.basename(dir) || dir,
            projectRoot: dir,
            artifactName: entry.name,
            kind: rule.kind,
            bytes: measured.bytes,
            files: measured.files,
            lastModifiedMs: mtimeMs,
            staleDays,
            rebuildHint: rule.rebuildHint,
          });
        }
        continue;
      }

      if (depth + 1 <= maxDepth) {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }

  artifacts.sort((a, b) => b.bytes - a.bytes);
  const totalBytes = artifacts.reduce((sum, item) => sum + item.bytes, 0);

  return {
    root,
    totalBytes,
    artifacts: artifacts.slice(0, 150),
    truncated,
    durationMs: Date.now() - startedAt,
  };
}
