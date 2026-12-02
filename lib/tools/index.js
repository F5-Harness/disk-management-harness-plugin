import { createRequire } from 'node:module';
import { createDiskEngine } from '../engine/index.js';
import { createDiskToolSpecs } from './definitions.js';

const require = createRequire(import.meta.url);

function tryLoadDshDefineTool() {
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
 * or raw `ctx.tools.register` JSON-Schema contract otherwise.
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
    execute: spec.execute,
  };
}

/**
 * Register all disk management tools onto `ctx.tools` and return a cleanup disposer.
 * Supports:
 *  - `options.engine`: existing DiskEngine instance (otherwise creates one)
 *  - `options.ensureDashboard`: callback invoked once on first workflow tool call (and on disk_dashboard_start)
 *  - `options.confirmExecution`: optional human-approval callback for `disk_plan_execute`
 *  - `options.defineTool`: optional `@deepseek-ai/dsh-tools` `defineTool` helper
 */
export function registerDiskTools(ctx, options = {}) {
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('ctx.tools.register is required to register disk tools.');
  }

  const ownsEngine = !options.engine;
  const engine = options.engine ?? createDiskEngine(options);
  const defineToolFn = options.defineTool === undefined ? tryLoadDshDefineTool() : options.defineTool;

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

  const specs = createDiskToolSpecs(engine, {
    ensureDashboard: typeof options.ensureDashboard === 'function' ? ensureDashboardHook : undefined,
    confirmExecution: options.confirmExecution,
  });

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
