/**
 * disk-management-harness-plugin — Phase 1 DSH Cordis Host Plugin Scaffold.
 *
 * Registers minimal bundle lifecycle and a read-only status stub on `ctx.tools`.
 * Full disk analysis, approval queue, recycle-bin execution, and live dashboard
 * server (127.0.0.1:1202) are specified in docs/ARCHITECTURE.md for Phase 2+.
 */

export const name = 'disk-management-harness-plugin';
export const inject = ['tools'];

export const DEFAULT_CONFIG = Object.freeze({
  dashboardHost: '127.0.0.1',
  dashboardPort: 1202,
});

/**
 * Cordis plugin entry point.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULT_CONFIG>} [config]
 */
export function apply(ctx, config = {}) {
  const resolved = {
    dashboardHost: config.dashboardHost || DEFAULT_CONFIG.dashboardHost,
    dashboardPort: Number(config.dashboardPort ?? DEFAULT_CONFIG.dashboardPort) || 1202,
  };

  if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
    ctx?.logger?.warn?.('disk-management-harness-plugin: ctx.tools.register unavailable; skipping tool registration.');
    return;
  }

  ctx.effect(() => {
    const dispose = ctx.tools.register({
      name: 'disk_plugin_status',
      description:
        'Phase 1 scaffold status tool. Reports plugin readiness, configured dashboard endpoint, and safety mode without touching any disk.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      execute: async () => ({
        plugin: name,
        phase: 1,
        ready: true,
        dashboard: {
          host: resolved.dashboardHost,
          port: resolved.dashboardPort,
          url: `http://${resolved.dashboardHost}:${resolved.dashboardPort}`,
          lifecycle: 'runtime-on-first-workflow-tool',
        },
        safety: {
          readOnlyScaffold: true,
          autoCleanDefaultOff: true,
          recycleBinRequired: true,
          pathGuardRequired: true,
          auditLogRequired: true,
        },
      }),
    });

    return () => {
      if (typeof dispose === 'function') dispose();
    };
  });
}

export default { name, inject, apply };
