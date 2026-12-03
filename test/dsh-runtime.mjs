import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Locate a real `@deepseek-ai/*` DSH runtime for contract tests. Checked in order:
 * `DSH_RUNTIME_NODE_MODULES`, the isolated `%TEMP%\dsh-compat-test` install, and the
 * dependencies of a global `npm install -g @deepseek-ai/dsh`.
 */
const REQUIRED = ['cordis', 'dsh-tools', 'dsh-skill', 'dsh-system-prompt', 'dsh-tool-executor-native'];

function candidates() {
  const out = [];
  if (process.env.DSH_RUNTIME_NODE_MODULES) out.push(process.env.DSH_RUNTIME_NODE_MODULES);
  out.push(path.join(os.tmpdir(), 'dsh-compat-test', 'node_modules', '@deepseek-ai'));
  if (process.env.APPDATA) {
    out.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'));
  }
  return out;
}

export const DSH_RUNTIME_DIR =
  candidates().find((dir) => REQUIRED.every((pkg) => fs.existsSync(path.join(dir, pkg, 'package.json')))) ?? null;

export async function importDshRuntime() {
  const load = (pkg) => import(pathToFileURL(path.join(DSH_RUNTIME_DIR, pkg, 'lib', 'index.js')).href);
  const [cordis, systemPrompt, tools, skill, executor] = await Promise.all([
    load('cordis'),
    load('dsh-system-prompt'),
    load('dsh-tools'),
    load('dsh-skill'),
    load('dsh-tool-executor-native'),
  ]);
  return {
    Context: cordis.Context,
    SystemPromptService: systemPrompt.default,
    ToolsService: tools.default,
    defineTool: tools.defineTool,
    SkillRegistry: skill.default,
    NativeToolExecutor: executor,
  };
}
