import { createDashboard } from './dashboard.js';
import { createDiskEngine } from './engine/index.js';
import { discoverBundledSkills, registerBundledSkills } from './skills.js';
import { buildToolRegistration, registerDiskTools, tryLoadDshDefineTool } from './tools/index.js';

/**
 * disk-management-harness-plugin — DSH Cordis Plugin Bundle.
 *
 * Wires the standalone Windows disk engine, all 22 DSH tools (`disk_plugin_status`
 * + 21 engine tools), bundled workflow skills on `ctx.skills`, fail-closed human
 * approval via `ctx.approval`, and the lazy-start loopback live dashboard
 * (`127.0.0.1:1202`) inside Cordis `ctx.effect` lifecycle.
 */

export const name = 'disk-management-harness-plugin';
export const inject = ['tools', 'skills'];

export const DEFAULT_CONFIG = Object.freeze({
  dashboardHost: '127.0.0.1',
  dashboardPort: 1202,
});

function formatEndpoint(host, port) {
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

function summarizeScanEvent(toolName, result) {
  if (!result || result.ok === false) return null;
  switch (toolName) {
    case 'disk_overview':
      return {
        type: 'overview',
        tool: toolName,
        message: `Scanned ${Array.isArray(result.drives) ? result.drives.length : 0} drive(s)`,
      };
    case 'disk_cache_scan':
      return {
        type: 'scan',
        tool: toolName,
        message: `Cache scan found ${result.totalReclaimableBytes ?? 0} reclaimable bytes`,
      };
    case 'disk_audit':
      return {
        type: 'audit',
        tool: toolName,
        message: `Disk audit completed (${Array.isArray(result.areas) ? result.areas.length : 0} areas)`,
      };
    case 'disk_tree_scan':
      return {
        type: 'scan',
        tool: toolName,
        message: `Tree scan on ${result.root}: ${result.totalFiles ?? 0} files (${result.totalBytes ?? 0} bytes)`,
      };
    case 'disk_duplicate_scan':
      return {
        type: 'scan',
        tool: toolName,
        message: `Duplicate scan on ${result.root}: ${result.groupCount ?? 0} group(s)`,
      };
    case 'disk_dev_artifacts_scan':
      return {
        type: 'scan',
        tool: toolName,
        message: `Dev-artifact scan on ${result.root}: ${Array.isArray(result.artifacts) ? result.artifacts.length : 0} artifact(s)`,
      };
    default:
      return null;
  }
}

/**
 * Cordis plugin entry point.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULT_CONFIG> & Record<string, any>} [config]
 */
export function apply(ctx, config = {}) {
  const dashboardHost = config.dashboardHost || DEFAULT_CONFIG.dashboardHost;
  const rawPort = config.dashboardPort !== undefined ? Number(config.dashboardPort) : DEFAULT_CONFIG.dashboardPort;
  const dashboardPort = Number.isInteger(rawPort) && rawPort >= 0 ? rawPort : DEFAULT_CONFIG.dashboardPort;

  if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
    ctx?.logger?.warn?.('disk-management-harness-plugin: ctx.tools.register unavailable; skipping plugin setup.');
    return;
  }

  ctx.effect(() => {
    const ownsEngine = !config.engine;
    const engineOptions = {
      ...(config.stateDir ? { stateDir: config.stateDir } : {}),
      ...(config.legacyHistoryDir ? { legacyHistoryDir: config.legacyHistoryDir } : {}),
      ...(config.env ? { env: config.env } : {}),
      ...(typeof config.recycleFn === 'function' ? { recycleFn: config.recycleFn } : {}),
      ...(typeof config.getDrives === 'function' ? { getDrives: config.getDrives } : {}),
      ...(typeof config.getCacheTargets === 'function' ? { getCacheTargets: config.getCacheTargets } : {}),
      ...(typeof config.scanCacheTargets === 'function' ? { scanCacheTargets: config.scanCacheTargets } : {}),
      ...(typeof config.runDiskAudit === 'function' ? { runDiskAudit: config.runDiskAudit } : {}),
    };
    const engine = config.engine ?? createDiskEngine(engineOptions);

    const buildSnapshot = () => {
      const drives = engine.getDrives();
      const allPlans = engine.queue.listPlans();
      const monitorState = engine.monitor.getState();
      const auditLog = engine.queue.readAuditLog({ limit: 10, offset: 0 });
      const autoCleanPolicy = engine.autoCleaner.getPolicy();

      return {
        drives,
        plans: {
          total: allPlans.length,
          pendingCount: allPlans.filter((p) => p.status === 'pending').length,
          executedCount: allPlans.filter((p) => p.status === 'executed').length,
          dismissedCount: allPlans.filter((p) => p.status === 'dismissed').length,
          recent: allPlans.slice(0, 10).map((p) => ({
            id: p.id,
            title: p.title,
            status: p.status,
            itemCount: p.items.length,
            totalEstimatedBytes: p.totalEstimatedBytes,
            createdAt: p.createdAt,
            executedAt: p.executedAt ?? null,
          })),
        },
        alerts: {
          enabled: monitorState.enabled,
          intervalMinutes: monitorState.intervalMinutes,
          lastCheckedAt: monitorState.lastCheckedAt,
          activeCount: monitorState.activeAlerts.length,
          active: monitorState.activeAlerts.slice(0, 10),
        },
        audit: {
          total: auditLog.total,
          recent: auditLog.entries,
        },
        autoCleanPolicy,
      };
    };

    const dashboard = createDashboard({
      host: dashboardHost,
      port: dashboardPort,
      getSnapshot: buildSnapshot,
    });

    let publishChain = Promise.resolve();
    const enqueuePublish = (event) => {
      const next = publishChain.then(() => dashboard.publish(event)).catch(() => {});
      publishChain = next;
      return next;
    };

    const unsubscribers = [];
    unsubscribers.push(
      engine.queue.subscribe(({ type, payload }) => {
        if (type === 'plan.created') {
          void enqueuePublish({
            type: 'plan',
            message: `Staged cleanup plan "${payload.title}" (${payload.items.length} items)`,
          });
        } else if (type === 'plan.updated') {
          void enqueuePublish({
            type: 'plan',
            message: `Plan "${payload.title}" marked ${payload.status}`,
          });
        } else if (type === 'plan.executed' && payload?.plan) {
          void enqueuePublish({
            type: 'cleanup',
            message: `Executed plan "${payload.plan.title}": ${payload.audit.itemsMoved} item(s), ${payload.audit.bytesReclaimed} bytes recycled`,
          });
        }
      }),
    );

    unsubscribers.push(
      engine.autoCleaner.subscribe(({ type, payload }) => {
        if (type === 'autoclean.policy') {
          void enqueuePublish({
            type: 'policy',
            message: `Auto-clean policy updated (agent=${payload.allowAgentAutoClean}, alert=${payload.autoCleanOnAlert})`,
          });
        } else if (type === 'autoclean.completed') {
          void enqueuePublish({
            type: 'cleanup',
            message: `Safe auto-clean moved ${payload.itemsMoved} item(s) (${payload.bytesReclaimed} bytes)`,
          });
        }
      }),
    );

    const inFlightAutoCleanDrives = new Set();

    unsubscribers.push(
      engine.monitor.subscribe(({ type, payload }) => {
        if (type === 'monitor.updated') {
          void enqueuePublish({
            type: 'monitor',
            message: `Monitor updated (enabled=${payload.enabled}, activeAlerts=${payload.activeAlerts.length})`,
          });
        } else if (type === 'monitor.checked') {
          void enqueuePublish({
            type: 'monitor',
            message: `Monitor checked drives (${payload.newAlerts.length} new alert(s), ${payload.state.activeAlerts.length} active)`,
          });

          if (
            Array.isArray(payload.newAlerts) &&
            payload.newAlerts.length > 0 &&
            engine.autoCleaner.getPolicy().autoCleanOnAlert
          ) {
            for (const alert of payload.newAlerts) {
              const driveKey = String(alert.drive || 'ALL').toUpperCase();
              if (inFlightAutoCleanDrives.has(driveKey)) continue;
              inFlightAutoCleanDrives.add(driveKey);
              void Promise.resolve()
                .then(() =>
                  engine.autoCleaner.runSafeAutoClean({
                    source: 'scheduler',
                    drive: alert.drive,
                  }),
                )
                .catch((err) => {
                  ctx?.logger?.warn?.(
                    `disk-management-harness-plugin: scheduled auto-clean failed for ${alert.drive}: ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                })
                .finally(() => {
                  inFlightAutoCleanDrives.delete(driveKey);
                });
            }
          }
        }
      }),
    );

    engine.monitor.start();

    const bundledSkills = discoverBundledSkills();
    const defineToolFn = config.defineTool === undefined ? tryLoadDshDefineTool() : config.defineTool;

    const statusToolDef = buildToolRegistration(
      {
        name: 'disk_plugin_status',
        description:
          'Read-only plugin status tool. Reports readiness, registered tool/skill counts, live dashboard endpoint state, and active safety gates without modifying any disk.',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async () => {
          const dashStatus = dashboard.status;
          const configuredUrl = formatEndpoint(dashboardHost, dashStatus.port || dashboardPort);
          return {
            plugin: name,
            phase: 2,
            ready: true,
            toolCount: 22,
            skills: bundledSkills.map((s) => s.name),
            dashboard: {
              host: dashStatus.host,
              port: dashStatus.port,
              status: dashStatus.status,
              url: dashStatus.url ?? configuredUrl,
              activeUrl: dashStatus.url,
              lifecycle: 'runtime-on-first-workflow-tool',
              ...(dashStatus.error ? { error: dashStatus.error } : {}),
            },
            safety: {
              readOnlyScaffold: false,
              autoCleanDefaultOff: true,
              recycleBinRequired: true,
              pathGuardRequired: true,
              identityRevalidationRequired: true,
              humanApprovalRequired: true,
              auditLogRequired: true,
            },
          };
        },
      },
      defineToolFn,
    );

    const disposeStatusTool = ctx.tools.register(statusToolDef);
    const disposeEngineTools = registerDiskTools(ctx, {
      engine,
      defineTool: defineToolFn,
      ...(typeof config.confirmExecution === 'function' ? { confirmExecution: config.confirmExecution } : {}),
      ensureDashboard: async () => dashboard.ensureStarted(),
      onToolComplete: async ({ toolName, result }) => {
        const scanEvent = summarizeScanEvent(toolName, result);
        if (scanEvent) {
          await enqueuePublish(scanEvent);
        } else {
          await publishChain;
        }
      },
    });
    const disposeSkills = registerBundledSkills(ctx);

    return async () => {
      if (typeof disposeSkills === 'function') disposeSkills();
      if (typeof disposeEngineTools === 'function') disposeEngineTools();
      if (typeof disposeStatusTool === 'function') disposeStatusTool();
      for (const unsub of unsubscribers) {
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      await dashboard.close();
      if (ownsEngine) {
        engine.dispose();
      }
    };
  });
}

export default { name, inject, apply };
