import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Deterministic synthetic directory tree for engine benchmarks.
 *
 * planFixture() is pure: it returns every directory, every file (size + content spec) and the
 * exact results the engine scanners must report for that tree. materializeFixture() writes it.
 * The plan's expectations encode the scanners' documented rules (duplicate scanner skips
 * node_modules; dev-artifact rules need a parent marker file), so a mismatch means either the
 * engine changed behaviour or the fixture is stale.
 */

export const FIXTURE_VERSION = 1;
const BASE_MARKER = '.dsh-disk-bench';
const POOL_BYTES = 1 << 20;
const PARTIAL_SAMPLE = 16 * 1024;

export const PROFILES = Object.freeze({
  small: { files: 2_000, filesPerDir: 25, dupGroups: 10, decoyPairs: 5, projects: 4 },
  medium: { files: 20_000, filesPerDir: 40, dupGroups: 60, decoyPairs: 30, projects: 20 },
  large: { files: 100_000, filesPerDir: 50, dupGroups: 200, decoyPairs: 100, projects: 60 },
});

const EXTENSIONS = ['txt', 'log', 'json', 'bin', 'png', 'dll', 'js', 'dat', 'cache', ''];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function intBetween(rand, lo, hi) {
  return lo + Math.floor(rand() * (hi - lo + 1));
}

function regularFileSize(rand) {
  const r = rand();
  if (r < 0.7) return intBetween(rand, 64, 4 * 1024);
  if (r < 0.99) return intBetween(rand, 4 * 1024, 32 * 1024);
  return intBetween(rand, 64 * 1024, 512 * 1024);
}

const pad = (n, w = 4) => String(n).padStart(w, '0');

function leafDir(i) {
  return path.join('tree', `g${pad(i % 16, 2)}`, `h${pad(Math.floor(i / 16) % 32, 2)}`, `leaf${pad(i, 5)}`);
}

/**
 * @param {keyof typeof PROFILES} profileName
 * @param {number} [seed]
 */
export function planFixture(profileName, seed = 0xd15c) {
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`Unknown profile "${profileName}". Use one of: ${Object.keys(PROFILES).join(', ')}`);
  const rand = mulberry32(seed);
  const files = [];
  let nextSeed = 1;

  const projectFiles = [];
  const artifacts = [];
  let nodeModulesFiles = 0;

  const addProjectFile = (rel, size, artifactIndex = -1, inNodeModules = false) => {
    const file = { rel, size, content: { kind: 'unique', seed: nextSeed++ } };
    projectFiles.push(file);
    if (artifactIndex >= 0) artifacts[artifactIndex].bytes += size;
    if (inNodeModules) nodeModulesFiles += 1;
  };
  const addArtifact = (rel, kind) => {
    artifacts.push({ rel, kind, bytes: 0 });
    return artifacts.length - 1;
  };

  for (let p = 0; p < profile.projects; p += 1) {
    const kind = p % 4;
    const proj = path.join('projects', `p${pad(p, 3)}`);
    if (kind === 0 || kind === 1) {
      addProjectFile(path.join(proj, 'package.json'), 200);
      const nm = addArtifact(path.join(proj, 'node_modules'), 'node_modules');
      for (let k = 0; k < 6; k += 1) {
        for (let f = 0; f < 8; f += 1) {
          addProjectFile(path.join(proj, 'node_modules', `pkg${k}`, `m${f}.js`), regularFileSize(rand), nm, true);
        }
      }
      const dist = addArtifact(path.join(proj, 'dist'), 'build_output');
      for (let f = 0; f < 10; f += 1) addProjectFile(path.join(proj, 'dist', `chunk${f}.js`), regularFileSize(rand), dist);
    } else if (kind === 2) {
      addProjectFile(path.join(proj, 'pyproject.toml'), 300);
      const pc = addArtifact(path.join(proj, 'src', '__pycache__'), 'cache_dir');
      for (let f = 0; f < 12; f += 1) addProjectFile(path.join(proj, 'src', '__pycache__', `mod${f}.pyc`), regularFileSize(rand), pc);
      addProjectFile(path.join(proj, 'src', 'main.py'), 900);
      const venv = addArtifact(path.join(proj, '.venv'), 'python_venv');
      for (let f = 0; f < 20; f += 1) addProjectFile(path.join(proj, '.venv', 'Lib', `site${f}.py`), regularFileSize(rand), venv);
    } else {
      addProjectFile(path.join(proj, 'Cargo.toml'), 250);
      const target = addArtifact(path.join(proj, 'target'), 'rust_target');
      for (let f = 0; f < 15; f += 1) addProjectFile(path.join(proj, 'target', 'debug', `obj${f}.o`), regularFileSize(rand), target);
      // Negative control: "dist" without any parent marker must not be reported.
      for (let f = 0; f < 3; f += 1) addProjectFile(path.join(proj, 'docs', 'dist', `page${f}.html`), regularFileSize(rand));
    }
  }

  const dupFiles = [];
  let dupWasted = 0;
  for (let g = 0; g < profile.dupGroups; g += 1) {
    const size = intBetween(rand, 64 * 1024, 2 * 1024 * 1024);
    const copies = intBetween(rand, 2, 4);
    const contentSeed = nextSeed++;
    for (let c = 0; c < copies; c += 1) {
      dupFiles.push({ size, content: { kind: 'unique', seed: contentSeed }, name: `dup${pad(g)}_${c}.bin` });
    }
    dupWasted += size * (copies - 1);
  }

  const decoyFiles = [];
  for (let d = 0; d < profile.decoyPairs; d += 1) {
    const size = intBetween(rand, 4 * PARTIAL_SAMPLE, 1024 * 1024);
    const groupSeed = nextSeed++;
    for (let v = 0; v < 2; v += 1) {
      decoyFiles.push({ size, content: { kind: 'decoy', seed: groupSeed, variant: v + 1 }, name: `decoy${pad(d)}_${v}.bin` });
    }
  }

  const regularCount = profile.files - projectFiles.length - dupFiles.length - decoyFiles.length;
  if (regularCount < 0) throw new Error(`Profile "${profileName}" has more special files than its file budget.`);
  const leafCount = Math.max(1, Math.ceil((regularCount + dupFiles.length + decoyFiles.length) / profile.filesPerDir));

  for (let i = 0; i < regularCount; i += 1) {
    const ext = EXTENSIONS[i % EXTENSIONS.length];
    files.push({
      rel: path.join(leafDir(i % leafCount), `f${pad(i, 6)}${ext ? `.${ext}` : ''}`),
      size: regularFileSize(rand),
      content: { kind: 'unique', seed: nextSeed++ },
    });
  }
  for (const f of [...dupFiles, ...decoyFiles]) {
    files.push({ rel: path.join(leafDir(intBetween(rand, 0, leafCount - 1)), f.name), size: f.size, content: f.content });
  }
  files.push(...projectFiles);

  const dirs = new Set();
  for (const f of files) {
    let d = path.dirname(f.rel);
    while (d !== '.' && !dirs.has(d)) {
      dirs.add(d);
      d = path.dirname(d);
    }
  }

  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  return {
    version: FIXTURE_VERSION,
    profile: profileName,
    seed,
    dirs: [...dirs].sort(),
    files,
    expected: {
      tree: { totalFiles: files.length, totalBytes, totalDirs: dirs.size },
      duplicates: {
        minSizeBytes: 1024,
        scannedFiles: files.length - nodeModulesFiles,
        groups: profile.dupGroups,
        totalWastedBytes: dupWasted,
      },
      devArtifacts: {
        minBytes: 0,
        count: artifacts.length,
        totalBytes: artifacts.reduce((s, a) => s + a.bytes, 0),
      },
    },
  };
}

let pool = null;
function contentPool() {
  if (pool) return pool;
  pool = Buffer.allocUnsafe(POOL_BYTES);
  const rand = mulberry32(0x9e3779b9);
  for (let i = 0; i < POOL_BYTES; i += 4) pool.writeUInt32LE((rand() * 4294967296) >>> 0, i);
  return pool;
}

function fillFromPool(buf, offset) {
  const src = contentPool();
  let written = 0;
  let at = offset % POOL_BYTES;
  while (written < buf.length) {
    const n = src.copy(buf, written, at, Math.min(POOL_BYTES, at + (buf.length - written)));
    written += n;
    at = 0;
  }
}

/** Bytes for one planned file; identical specs give identical bytes, distinct seeds never collide. */
export function renderContent(size, spec) {
  const buf = Buffer.allocUnsafe(size);
  fillFromPool(buf, Math.imul(spec.seed, 7919) >>> 0);
  const id = Buffer.from(`#${spec.seed}#`.padEnd(16, '.'));
  id.copy(buf, 0, 0, Math.min(16, size));
  if (spec.kind === 'decoy') {
    // Same 16 KiB head and tail as its sibling, different middle: survives the partial hash,
    // must be split by the full SHA-256.
    Buffer.from(`~variant${spec.variant}~`).copy(buf, Math.floor(size / 2));
  }
  return buf;
}

export function defaultFixtureBase() {
  return path.join(os.tmpdir(), 'dsh-disk-bench');
}

function manifestPath(base, profile) {
  return path.join(base, `${profile}.manifest.json`);
}

function readManifest(base, profile) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(base, profile), 'utf8'));
  } catch {
    return null;
  }
}

async function writeAllLimited(items, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

/**
 * Ensure the fixture exists under `base/<profile>` and matches the current plan.
 * The tree root contains only fixture data; the manifest sits beside it so scans never see it.
 * @returns {Promise<{ root: string, plan: ReturnType<typeof planFixture>, generated: boolean }>}
 */
export async function ensureFixture(profileName, { base = defaultFixtureBase(), regenerate = false, log = () => {} } = {}) {
  const plan = planFixture(profileName);
  const absBase = path.resolve(base);
  const root = path.join(absBase, profileName);
  const markerPath = path.join(absBase, BASE_MARKER);

  if (fs.existsSync(absBase) && fs.readdirSync(absBase).length > 0 && !fs.existsSync(markerPath)) {
    throw new Error(`Refusing to use ${absBase}: it is not empty and has no ${BASE_MARKER} marker.`);
  }
  fs.mkdirSync(absBase, { recursive: true });
  fs.writeFileSync(markerPath, 'disk-management-harness-plugin bench fixtures\n');

  const manifest = readManifest(absBase, profileName);
  const current =
    !regenerate &&
    manifest?.version === FIXTURE_VERSION &&
    manifest.seed === plan.seed &&
    manifest.files === plan.files.length &&
    manifest.totalBytes === plan.expected.tree.totalBytes &&
    fs.existsSync(root);
  if (current) return { root, plan, generated: false };

  fs.rmSync(manifestPath(absBase, profileName), { force: true });
  fs.rmSync(root, { recursive: true, force: true });

  const mb = (plan.expected.tree.totalBytes / 1048576).toFixed(1);
  log(`Generating "${profileName}" fixture: ${plan.files.length} files, ${plan.dirs.length} dirs, ${mb} MiB at ${root}`);
  const t0 = Date.now();
  fs.mkdirSync(root, { recursive: true });
  for (const d of plan.dirs) fs.mkdirSync(path.join(root, d), { recursive: true });
  await writeAllLimited(plan.files, 32, (f) => fsp.writeFile(path.join(root, f.rel), renderContent(f.size, f.content)));
  log(`Fixture written in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  fs.writeFileSync(
    manifestPath(absBase, profileName),
    JSON.stringify(
      { version: FIXTURE_VERSION, profile: profileName, seed: plan.seed, files: plan.files.length, totalBytes: plan.expected.tree.totalBytes },
      null,
      2,
    ),
  );
  return { root, plan, generated: true };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const profile = get('--profile') ?? 'medium';
  const { root } = await ensureFixture(profile, {
    base: get('--dir') ?? defaultFixtureBase(),
    regenerate: args.includes('--regenerate'),
    log: (m) => console.error(m),
  });
  console.log(root);
}
