import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Build validation failed: ${msg}`);
  }
}

async function main() {
  const pkgPath = path.join(ROOT, 'package.json');
  assert(fs.existsSync(pkgPath), 'package.json is missing');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  assert(pkg.type === 'module', 'package.json must set "type": "module"');
  assert(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.trim() !== '', 'package.json must declare engines.dsh SemVer');
  assert(!pkg.dsh?.compatibility, 'package.json must not use undocumented dsh.compatibility; use engines.dsh instead');
  assert(pkg.dsh?.bundle?.patch, 'package.json must declare dsh.bundle.patch');

  const patchPath = path.resolve(ROOT, pkg.dsh.bundle.patch);
  assert(fs.existsSync(patchPath), `Bundle patch file missing: ${pkg.dsh.bundle.patch}`);
  const patchText = fs.readFileSync(patchPath, 'utf8');
  assert(patchText.includes(pkg.name), `cordis.patch.yml must reference "${pkg.name}"`);

  const entryRel = pkg.exports?.['.'] || pkg.main;
  assert(typeof entryRel === 'string', 'package.json must define exports["."] or main');
  const entryPath = path.resolve(ROOT, entryRel);
  assert(fs.existsSync(entryPath), `Plugin entry missing: ${entryRel}`);

  const mod = await import(pathToFileURL(entryPath).href);
  assert(mod.name === pkg.name, `Plugin export "name" (${mod.name}) must match package.json name (${pkg.name})`);
  assert(typeof mod.apply === 'function', 'Plugin entry must export an apply(ctx, config) function');

  const skillPath = path.join(ROOT, 'skills', 'disk-cleanup', 'SKILL.md');
  assert(fs.existsSync(skillPath), 'skills/disk-cleanup/SKILL.md is missing');

  const distDir = path.join(ROOT, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const manifest = {
    name: pkg.name,
    version: pkg.version,
    patch: pkg.dsh.bundle.patch,
    entry: entryRel,
    skills: ['skills/disk-cleanup/SKILL.md'],
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(distDir, 'bundle-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  console.log(`[build] Verified DSH bundle "${pkg.name}@${pkg.version}" -> dist/bundle-manifest.json`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
