import { createRequire } from 'node:module';
import { createDiskEngine } from '../engine/index.js';
import { createDiskToolSpecs } from './definitions.js';

const require = createRequire(import.meta.url);

export function tryLoadDshDefineTool() {
  try {
    const mod = require('@deepseek-ai/dsh-tools');
    return typeof mod?.defineTool === 'function' ? mod.defineTool : null;
  } catch {
    return null;
  }
}

function convertSchemaNode(node) {
  if (!node || typeof node !== 'object') return node;
  const copy = { ...node };
  delete copy.required;

  if (copy.type === 'object' && copy.properties && typeof copy.properties === 'object') {
    const { schema } = convertPropertyMap(copy.properties, copy.additionalProperties);
    copy.properties = schema.properties;
    if (schema.required) copy.required = schema.required;
    if (copy.additionalProperties === undefined) copy.additionalProperties = false;
  } else if (copy.type === 'array' && copy.items) {
    copy.items = convertSchemaNode(copy.items);
  }
  return copy;
}

/**
 * Convert DSH `ParameterSchemaSpec` field map into standard JSON Schema object.
 */
export function toRawJsonSchema(paramMap = {}) {
  return convertPropertyMap(paramMap, false).schema;
}

function convertPropertyMap(paramMap, additionalProperties = false) {
  const properties = {};
  const required = [];

  for (const [key, rawSpec] of Object.entries(paramMap || {})) {
    if (!rawSpec || typeof rawSpec !== 'object') continue;
    if (rawSpec.required === true) required.push(key);
    properties[key] = convertSchemaNode(rawSpec);
  }

  const schema = {
    type: 'object',
    properties,
    additionalProperties,
  };
  if (required.length > 0) schema.required = required;
  return { schema };
}

/**
 * Build a tool definition compatible with DSH `defineTool` when available,
 * or raw `ctx.tools.register` DSH `ToolDefinition` contract (including mandatory `output`).
 */
export function buildToolRegistration(spec, defineToolFn = null) {
  if (typeof defineToolFn === 'function') {
    return defineToolFn({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters ?? {},
      output: spec.output,
      execute: spec.execute,
    });
  }

  return {
    name: spec.name,
    description: spec.description,
    parameters: toRawJsonSchema(spec.parameters),
    output: spec.output,
    execute: spec.execute,
  };
}

/**
 * Shared fail-closed DSH human approval helper using `ctx.approval` (`@deepseek-ai/dsh-user-approval`).
 * Rejects whenever the approval service is absent, no agent session is active, or the
 * user does not grant `'allowed-once'`.
 */
async function requestDshApproval(ctx, { exec, toolName, reason, displayReasonEn, actionLabel }) {
  const approval = typeof ctx?.get === 'function' ? ctx.get('approval') : ctx?.approval;
  if (!approval || typeof approval.request !== 'function') {
    throw new Error(
      `Human approval is required for ${actionLabel}, but DSH approval service (ctx.approval) is unavailable.`,
    );
  }
  if (!exec?.agent) {
    throw new Error(
      `Human approval is required for ${actionLabel}, but no active agent session is available to prompt the user.`,
    );
  }

  const outcome = await approval.request({
    agent: exec.agent,
    toolName,
    ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
    reason,
    displayReason: { en: displayReasonEn },
    ...(exec.signal ? { signal: exec.signal } : {}),
  });

  if (outcome === 'allowed-once') {
    return true;
  }

  throw new Error(`Human approval was not granted for ${actionLabel} (outcome: ${outcome}).`);
}

/**
 * Fail-closed human approval gate for `disk_plan_execute`.
 */
export function createDshApprovalGate(ctx) {
  return async ({ plan, items, exec }) => {
    const totalBytes = items.reduce((sum, item) => sum + (item.estimatedBytes || 0), 0);
    const preview = items
      .slice(0, 5)
      .map((item) => item.path)
      .join(', ');
    const suffix = items.length > 5 ? ` (+${items.length - 5} more)` : '';
    const reason = `Move ${items.length} item(s) (${totalBytes} bytes) to the Windows Recycle Bin for plan "${plan.title}": ${preview}${suffix}`;

    return requestDshApproval(ctx, {
      exec,
      toolName: 'disk_plan_execute',
      reason,
      displayReasonEn: `Approve moving ${items.length} item(s) (${totalBytes} bytes) to the Windows Recycle Bin for cleanup plan "${plan.title}"?`,
      actionLabel: `cleanup plan "${plan.id}"`,
    });
  };
}

/**
 * Fail-closed human approval gate for enabling auto-clean flags in `disk_auto_clean_policy_set`.
 */
export function createDshPolicyApprovalGate(ctx) {
  return async ({ enablingAgent, enablingAlert, exec }) => {
    const flags = [
      enablingAgent ? 'allowAgentAutoClean=true' : null,
      enablingAlert ? 'autoCleanOnAlert=true' : null,
    ].filter(Boolean);
    const summary = flags.join(' and ');

    return requestDshApproval(ctx, {
      exec,
      toolName: 'disk_auto_clean_policy_set',
      reason: `Enable safe-only auto-clean policy (${summary})`,
      displayReasonEn: `Approve enabling automatic safe-cache cleanup (${summary})?`,
      actionLabel: `enabling auto-clean policy (${summary})`,
    });
  };
}

/**
 * Register all 21 disk management tools onto `ctx.tools` and return a cleanup disposer.
 * Supports:
 *  - `options.engine`: existing DiskEngine instance (otherwise creates one)
 *  - `options.ensureDashboard`: callback invoked once on first workflow tool call (and on disk_dashboard_start)
 *  - `options.onToolComplete`: optional async callback invoked after each tool execution settles
 *  - `options.confirmExecution`: optional human-approval callback for `disk_plan_execute` (defaults to fail-closed DSH `ctx.approval` gate)
 *  - `options.defineTool`: optional `@deepseek-ai/dsh-tools` `defineTool` helper
 */
export function registerDiskTools(ctx, options = {}) {
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('ctx.tools.register is required to register disk tools.');
  }

  const ownsEngine = !options.engine;
  const engine = options.engine ?? createDiskEngine(options);
  const defineToolFn = options.defineTool === undefined ? tryLoadDshDefineTool() : options.defineTool;
  const confirmExecution =
    typeof options.confirmExecution === 'function' ? options.confirmExecution : createDshApprovalGate(ctx);
  const confirmPolicyEnable =
    typeof options.confirmPolicyEnable === 'function'
      ? options.confirmPolicyEnable
      : createDshPolicyApprovalGate(ctx);

  let dashboardAttempted = false;
  let dashboardInFlight = null;
  let lastDashboardStatus = null;

  async function ensureDashboardHook(toolName, args) {
    if (typeof options.ensureDashboard !== 'function') return undefined;
    if (toolName !== 'disk_dashboard_start' && dashboardAttempted) {
      return lastDashboardStatus;
    }
    if (dashboardInFlight) return dashboardInFlight;

    dashboardInFlight = (async () => {
      try {
        const res = await options.ensureDashboard({
          toolName,
          args,
          reason: typeof args?.reason === 'string' ? args.reason : `workflow:${toolName}`,
        });
        lastDashboardStatus = res ?? null;
        dashboardAttempted = true;
        return lastDashboardStatus;
      } catch (err) {
        lastDashboardStatus = {
          status: 'port_conflict',
          host: '127.0.0.1',
          port: 1202,
          url: null,
          error: err instanceof Error ? err.message : String(err),
        };
        dashboardAttempted = true;
        return lastDashboardStatus;
      } finally {
        dashboardInFlight = null;
      }
    })();

    return dashboardInFlight;
  }

  const rawSpecs = createDiskToolSpecs(engine, {
    ensureDashboard: typeof options.ensureDashboard === 'function' ? ensureDashboardHook : undefined,
    confirmExecution,
    confirmPolicyEnable,
  });

  const specs =
    typeof options.onToolComplete === 'function'
      ? rawSpecs.map((spec) => ({
          ...spec,
          async execute(args, exec) {
            const result = await spec.execute(args, exec);
            await options.onToolComplete({ toolName: spec.name, args, result });
            return result;
          },
        }))
      : rawSpecs;

  const disposers = [];
  for (const spec of specs) {
    const toolDef = buildToolRegistration(spec, defineToolFn);
    const dispose = ctx.tools.register(toolDef);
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
    if (ownsEngine) {
      engine.dispose();
    }
  };
}

export { createDiskToolSpecs };
