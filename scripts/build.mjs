import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverBundledSkills } from '../lib/skills.js';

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
  assert(
    pkg.exports?.['./cordis.patch.yml'] === './cordis.patch.yml',
    'package.json exports must expose "./cordis.patch.yml"',
  );

  const patchPath = path.resolve(ROOT, pkg.dsh.bundle.patch);
  assert(fs.existsSync(patchPath), `Bundle patch file missing: ${pkg.dsh.bundle.patch}`);
  const patchText = fs.readFileSync(patchPath, 'utf8');
  assert(patchText.includes(pkg.name), `cordis.patch.yml must reference "${pkg.name}"`);
  assert(/\binject:\s*\[[^\]]*\btools\b[^\]]*\bskills\b/.test(patchText), 'cordis.patch.yml must inject [tools, skills]');

  const entryRel = pkg.exports?.['.'] || pkg.main;
  assert(typeof entryRel === 'string', 'package.json must define exports["."] or main');
  const entryPath = path.resolve(ROOT, entryRel);
  assert(fs.existsSync(entryPath), `Plugin entry missing: ${entryRel}`);

  const mod = await import(pathToFileURL(entryPath).href);
  assert(mod.name === pkg.name, `Plugin export "name" (${mod.name}) must match package.json name (${pkg.name})`);
  assert(
    Array.isArray(mod.inject) && mod.inject.includes('tools') && mod.inject.includes('skills'),
    'Plugin entry must export inject containing "tools" and "skills"',
  );
  assert(typeof mod.apply === 'function', 'Plugin entry must export an apply(ctx, config) function');

  const skills = discoverBundledSkills(path.join(ROOT, 'skills'));
  assert(skills.length > 0, 'At least one bundled skill under skills/<name>/SKILL.md is required');
  const skillRelPaths = skills.map((s) => path.relative(ROOT, s.skillFile).replace(/\\/g, '/'));

  const distDir = path.join(ROOT, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const manifest = {
    name: pkg.name,
    version: pkg.version,
    patch: pkg.dsh.bundle.patch,
    entry: entryRel,
    inject: mod.inject,
    skills: skillRelPaths,
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(distDir, 'bundle-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  console.log(
    `[build] Verified DSH bundle "${pkg.name}@${pkg.version}" (${skills.length} skills) -> dist/bundle-manifest.json`,
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
