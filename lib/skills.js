import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUNDLED_SKILL_RANK = 600;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DEFAULT_SKILLS_DIR = fileURLToPath(new URL('../skills/', import.meta.url));
const PROVIDER_NAME = 'disk-management-harness-plugin';

function stripWrappingQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse simple YAML frontmatter (`--- ... ---`) and markdown body from a SKILL.md file.
 */
export function parseSkillMarkdown(raw, fallbackName) {
  const normalized = raw.replace(/\r\n/g, '\n');
  let name = fallbackName;
  let description = '';
  let whenToUse;
  let content = normalized;

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---\n', 4);
    if (endIdx !== -1) {
      const frontmatter = normalized.slice(4, endIdx);
      content = normalized.slice(endIdx + 5).replace(/^\n+/, '');
      for (const line of frontmatter.split('\n')) {
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
        if (!match) continue;
        const key = match[1];
        const val = stripWrappingQuotes(match[2]);
        if (key === 'name' && val) name = val;
        else if (key === 'description' && val) description = val;
        else if ((key === 'whenToUse' || key === 'when-to-use') && val) whenToUse = val;
      }
    }
  }

  return {
    name,
    description: description || `${name} workflow skill`,
    ...(whenToUse ? { whenToUse } : {}),
    content,
  };
}

/**
 * Discover all bundled `skills/<name>/SKILL.md` entries synchronously.
 */
export function discoverBundledSkills(skillsDir = DEFAULT_SKILLS_DIR) {
  if (!fs.existsSync(skillsDir)) return [];
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  const skills = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(skillsDir, entry.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;

    const raw = fs.readFileSync(skillFile, 'utf8');
    const parsed = parseSkillMarkdown(raw, entry.name);
    if (!SKILL_NAME_RE.test(parsed.name)) {
      throw new Error(`Invalid bundled skill name "${parsed.name}" in ${skillFile}`);
    }

    skills.push({
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
      skillDir,
      skillFile,
      invocation: {
        modelInvocable: true,
        userInvocable: true,
      },
      source: 'bundled',
      provider: PROVIDER_NAME,
      resourceBase: {
        kind: 'directory',
        path: skillDir,
      },
      path: skillFile,
      rank: BUNDLED_SKILL_RANK,
    });
  }

  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Register bundled skills onto `ctx.skills` using `registerProvider` (DSH standard)
 * or `register` fallback, returning an exact cleanup disposer for HMR/unload.
 */
export function registerBundledSkills(ctx, options = {}) {
  const skillsDir = options.skillsDir ?? DEFAULT_SKILLS_DIR;
  const providerName = options.providerName ?? PROVIDER_NAME;
  const discovered = discoverBundledSkills(skillsDir);

  if (!ctx?.skills) {
    ctx?.logger?.warn?.('disk-management-harness-plugin: ctx.skills unavailable; skipping skill registration.');
    return () => {};
  }

  if (typeof ctx.skills.registerProvider === 'function') {
    const candidates = discovered.map((s) => ({
      name: s.name,
      description: s.description,
      ...(s.whenToUse ? { whenToUse: s.whenToUse } : {}),
      invocation: s.invocation,
      source: s.source,
      provider: providerName,
      resourceBase: s.resourceBase,
      path: s.path,
      rank: s.rank,
      locator: s,
    }));

    const provider = {
      name: providerName,
      list: async () => candidates,
      async get(candidate) {
        const target = candidate?.locator ?? discovered.find((s) => s.name === candidate?.name);
        if (!target) return undefined;
        const raw = await fsp.readFile(target.skillFile, 'utf8');
        const parsed = parseSkillMarkdown(raw, target.name);
        return {
          name: parsed.name,
          description: parsed.description,
          ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
          invocation: target.invocation,
          source: target.source,
          provider: providerName,
          resourceBase: target.resourceBase,
          path: target.path,
          content: parsed.content,
        };
      },
    };

    const dispose = ctx.skills.registerProvider(() => provider);
    return typeof dispose === 'function' ? dispose : () => {};
  }

  if (typeof ctx.skills.register === 'function') {
    const disposers = [];
    for (const s of discovered) {
      const raw = fs.readFileSync(s.skillFile, 'utf8');
      const parsed = parseSkillMarkdown(raw, s.name);
      const dispose = ctx.skills.register({
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
        invocation: s.invocation,
        source: s.source,
        resourceBase: s.resourceBase,
        path: s.path,
        content: parsed.content,
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    }
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
    };
  }

  ctx?.logger?.warn?.('disk-management-harness-plugin: ctx.skills has no registerProvider/register; skipping skills.');
  return () => {};
}
