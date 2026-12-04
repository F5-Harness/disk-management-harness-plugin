const DEFAULT_DASHBOARD = Object.freeze({
  host: '127.0.0.1',
  port: 1202,
});

function summarizePlan(plan) {
  return {
    id: plan.id,
    planId: plan.id,
    title: plan.title,
    summary: plan.summary,
    source: plan.source,
    createdAt: plan.createdAt,
    status: plan.status,
    itemCount: plan.items.length,
    totalEstimatedBytes: plan.totalEstimatedBytes,
    blockedCount: plan.items.filter((i) => Boolean(i.blockedReason)).length,
    executedAt: plan.executedAt ?? null,
  };
}

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

// Rendered model content must stay under 16 KiB (dsh-plugin-eval TOOL-09); keep headroom for render framing.
export const RENDER_BUDGET_BYTES = 14 * 1024;

function capList(list, max) {
  const arr = Array.isArray(list) ? list : [];
  return { items: arr.slice(0, max), omitted: Math.max(0, arr.length - max) };
}

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * Build a result with list limits, halving the largest limit that is above its floor until the
 * serialized result fits the render budget. Item counts alone cannot bound bytes: Windows paths vary.
 */
function fitToBudget(build, limits, floors) {
  const current = { ...limits };
  let result = build(current);
  while (jsonBytes(result) > RENDER_BUDGET_BYTES) {
    const key = Object.keys(current)
      .filter((k) => current[k] > floors[k])
      .sort((a, b) => current[b] - current[a])[0];
    if (!key) break;
    current[key] = Math.max(floors[key], Math.floor(current[key] / 2));
    result = build(current);
  }
  return result;
}

function withHint(result, omittedTotal, hint) {
  return omittedTotal > 0 ? { ...result, hint } : result;
}

function capTreeResult(res) {
  return fitToBudget(
    ({ children: maxChildren, largestFiles: maxLargest }) => {
      const children = capList(res.children, maxChildren);
      const largest = capList(res.largestFiles, maxLargest);
      return withHint(
        { ...res, children: children.items, childrenOmitted: children.omitted, largestFiles: largest.items, largestFilesOmitted: largest.omitted },
        children.omitted + largest.omitted,
        'Some entries were omitted to keep this result small. Scan one of the listed child folders to see more.',
      );
    },
    { children: 25, largestFiles: 15 },
    { children: 1, largestFiles: 1 },
  );
}

function capDuplicateResult(res) {
  const all = Array.isArray(res.duplicateGroups) ? res.duplicateGroups : [];
  const sorted = [...all].sort((a, b) => (b.wastedBytes || 0) - (a.wastedBytes || 0));
  const scannerOmitted = Math.max(0, (res.groupCount ?? all.length) - all.length);
  return fitToBudget(
    ({ groups: maxGroups, files: maxFiles }) => {
      const top = capList(sorted, maxGroups);
      let filesOmittedTotal = 0;
      const duplicateGroups = top.items.map((g) => {
        const files = capList(g.files, maxFiles);
        filesOmittedTotal += files.omitted;
        return { ...g, fileCount: Array.isArray(g.files) ? g.files.length : 0, files: files.items, filesOmitted: files.omitted };
      });
      const groupsOmitted = top.omitted + scannerOmitted;
      return withHint(
        { ...res, duplicateGroups, groupsOmitted },
        groupsOmitted + filesOmittedTotal,
        'Some groups or file paths were omitted to keep this result small. To see every copy of a group, re-run disk_duplicate_scan on a narrower folder or raise minSizeMb. Only stage copies you can see in full.',
      );
    },
    { groups: 20, files: 10 },
    { groups: 1, files: 2 },
  );
}

function capDevArtifactsResult(res) {
  return fitToBudget(
    ({ artifacts: max }) => {
      const artifacts = capList(res.artifacts, max);
      return withHint(
        { ...res, artifacts: artifacts.items, artifactsOmitted: artifacts.omitted },
        artifacts.omitted,
        'Some artifacts were omitted to keep this result small; the largest are kept. Re-run on a narrower folder to see the rest.',
      );
    },
    { artifacts: 40 },
    { artifacts: 1 },
  );
}

function errResult(code, error, extra = {}) {
  return { ok: false, code, error: error instanceof Error ? error.message : String(error), ...extra };
}

/**
 * Create the full set of DSH disk tool definitions matching `docs/ARCHITECTURE.md`.
 */
export function createDiskToolSpecs(engine, hooks = {}) {
  const workflowTools = new Set([
    'disk_dashboard_start',
    'disk_overview',
    'disk_cache_scan',
    'disk_audit',
    'disk_tree_scan',
    'disk_duplicate_scan',
    'disk_dev_artifacts_scan',
    'disk_propose_cleanup_plan',
    'disk_auto_clean_safe',
  ]);

  const runEnsureDashboard = async (toolName, args) => {
    if (!workflowTools.has(toolName) || typeof hooks.ensureDashboard !== 'function') {
      return undefined;
    }
    return hooks.ensureDashboard(toolName, args);
  };

  return [
    {
      name: 'disk_dashboard_start',
      description: 'Start or reuse the local disk dashboard HTTP server (default 127.0.0.1:1202; dashboardHost/dashboardPort config). Starts a local server but does not modify or delete any files. Use it when the user wants the visual dashboard; use disk_overview for a plain text summary.',
      parameters: {
        reason: { type: 'string', description: 'Optional reason for starting the dashboard.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string' },
            host: { type: 'string' },
            port: { type: 'number' },
            // null when the port is held by a foreign process (status: 'port_conflict').
            url: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
        render: renderJson,
      },
      async execute(args = {}) {
        if (typeof hooks.ensureDashboard !== 'function') {
          return {
            status: 'port_conflict',
            host: DEFAULT_DASHBOARD.host,
            port: DEFAULT_DASHBOARD.port,
            url: null,
            error: 'Dashboard lifecycle handler is not configured.',
          };
        }
        const status = await hooks.ensureDashboard('disk_dashboard_start', args);
        return (
          status ?? {
            status: 'port_conflict',
            host: DEFAULT_DASHBOARD.host,
            port: DEFAULT_DASHBOARD.port,
            url: null,
            error: 'Dashboard lifecycle handler returned no status.',
          }
        );
      },
    },
    {
      name: 'disk_overview',
      description: 'Read-only overview of Windows drives, free space, and available cache target count. Use this first for a quick summary; use disk_audit for a deeper breakdown by storage area.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        const dashboard = await runEnsureDashboard('disk_overview', args);
        const drives = engine.getDrives();
        const targets = engine.getCacheTargets();
        return {
          drives,
          cacheTargetCount: targets.length,
          ...(dashboard ? { dashboard } : {}),
        };
      },
    },
    {
      name: 'disk_cache_catalog',
      description: 'List known Windows cache cleanup catalog targets without modifying files.',
      parameters: {
        group: { type: 'string', description: 'Optional group filter (system, dev, browser, app, updates, history, orphan).' },
        risk: { type: 'string', enum: ['safe', 'caution'], description: 'Optional risk filter ("safe" or "caution").' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        let targets = engine.getCacheTargets();
        if (typeof args.group === 'string' && args.group.trim() !== '') {
          const g = args.group.trim().toLowerCase();
          targets = targets.filter((t) => String(t.group).toLowerCase() === g);
        }
        if (args.risk === 'safe' || args.risk === 'caution') {
          targets = targets.filter((t) => t.risk === args.risk);
        }
        return { targets };
      },
    },
    {
      name: 'disk_cache_scan',
      description: 'Read-only scan measuring reclaimable bytes across Windows cache catalog targets.',
      parameters: {
        drive: { type: 'string', description: 'Optional drive letter filter such as "C:" or "D:".' },
        ids: {
          type: 'array',
          description: 'Optional list of cache target IDs to scan.',
          items: { type: 'string' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        await runEnsureDashboard('disk_cache_scan', args);
        const ids = Array.isArray(args.ids) ? args.ids.filter((v) => typeof v === 'string') : undefined;
        const drive = typeof args.drive === 'string' && args.drive.trim() ? args.drive.trim() : undefined;
        const targets = await engine.scanCacheTargets(ids, drive);
        const totalReclaimableBytes = targets.reduce((sum, t) => sum + (t.bytes || 0), 0);
        return { totalReclaimableBytes, targets };
      },
    },
    {
      name: 'disk_audit',
      description: 'Read-only disk space audit of system, app, and personal storage areas plus advisory steps.',
      parameters: {
        force: { type: 'boolean', description: 'Set true to bypass cached audit results and re-measure.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        await runEnsureDashboard('disk_audit', args);
        const result = await engine.runDiskAudit(args.force === true);
        return {
          areas: result.areas ?? [],
          largestApps: result.largestApps ?? [],
          planSteps: result.plan?.steps ?? [],
          cached: Boolean(result.cached),
        };
      },
    },
    {
      name: 'disk_tree_scan',
      description: 'Read-only directory tree scan returning the largest children and top files of one folder; no files are changed. Lists are trimmed to fit the result size, with omitted counts and a hint. Use disk_duplicate_scan for duplicates instead.',
      parameters: {
        path: { type: 'string', required: true, description: 'Absolute directory path to scan.' },
        maxEntries: { type: 'number', description: 'Maximum filesystem entries to visit.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}, exec = {}) {
        await runEnsureDashboard('disk_tree_scan', args);
        try {
          const maxEntries = typeof args.maxEntries === 'number' ? args.maxEntries : undefined;
          const res = await engine.scanDirectoryTree(String(args.path || ''), { maxEntries, signal: exec.signal });
          return capTreeResult(res);
        } catch (err) {
          if (exec.signal?.aborted) throw err;
          return errResult('INVALID_SCAN_PATH', err, {
            root: String(args.path || ''),
            totalBytes: 0,
            totalFiles: 0,
            children: [],
            largestFiles: [],
          });
        }
      },
    },
    {
      name: 'disk_duplicate_scan',
      description: 'Read-only duplicate file scan (size, partial hash, full SHA-256) inside a directory; no files are changed. groupCount and totalWastedBytes cover every duplicate set found; the group and file lists are trimmed to fit the result size (largest waste first), with groupsOmitted/filesOmitted counts and a hint when anything was left out.',
      parameters: {
        path: { type: 'string', required: true, description: 'Absolute directory path to scan for duplicates.' },
        minSizeMb: { type: 'number', description: 'Minimum file size in MB (default 1).' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}, exec = {}) {
        await runEnsureDashboard('disk_duplicate_scan', args);
        try {
          const minSizeMb = typeof args.minSizeMb === 'number' ? args.minSizeMb : 1;
          const res = await engine.scanDuplicates(String(args.path || ''), {
            minSizeBytes: Math.max(0.001, minSizeMb) * 1024 * 1024,
            signal: exec.signal,
          });
          const { totalGroupCount, ...rest } = res;
          return capDuplicateResult({
            ...rest,
            groupCount: typeof totalGroupCount === 'number' ? totalGroupCount : res.duplicateGroups.length,
          });
        } catch (err) {
          if (exec.signal?.aborted) throw err;
          return errResult('INVALID_SCAN_PATH', err, {
            root: String(args.path || ''),
            groupCount: 0,
            totalWastedBytes: 0,
            duplicateGroups: [],
          });
        }
      },
    },
    {
      name: 'disk_dev_artifacts_scan',
      description: 'Read-only scan for rebuildable developer artifacts (node_modules, .venv, target, dist, build, .next) without modifying or deleting anything. The list is trimmed to fit the result size, with an omitted count and a hint. Use disk_propose_cleanup_plan to act on results.',
      parameters: {
        path: { type: 'string', required: true, description: 'Root folder containing developer projects.' },
        maxDepth: { type: 'number', description: 'Maximum traversal depth (1-10).' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}, exec = {}) {
        await runEnsureDashboard('disk_dev_artifacts_scan', args);
        try {
          const maxDepth = typeof args.maxDepth === 'number' ? args.maxDepth : undefined;
          const res = await engine.scanDevArtifacts(String(args.path || ''), { maxDepth, signal: exec.signal });
          return capDevArtifactsResult(res);
        } catch (err) {
          if (exec.signal?.aborted) throw err;
          return errResult('INVALID_SCAN_PATH', err, {
            root: String(args.path || ''),
            totalBytes: 0,
            artifacts: [],
          });
        }
      },
    },
    {
      name: 'disk_propose_cleanup_plan',
      description: 'Create a pending dry-run cleanup plan in the Approval Queue without deleting anything. Nothing is moved until a human-approved disk_plan_execute call.',
      parameters: {
        title: { type: 'string', required: true, description: 'Short plan title.' },
        summary: { type: 'string', required: true, description: 'Summary of proposed cleanup.' },
        items: {
          type: 'array',
          required: true,
          description: 'Proposed cleanup items validated by Path Guard.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              label: { type: 'string', required: true },
              path: { type: 'string', required: true },
              category: {
                type: 'string',
                required: true,
                enum: ['cache', 'duplicate', 'dev-artifact', 'large-file', 'custom'],
              },
              risk: { type: 'string', required: true, enum: ['safe', 'review', 'caution', 'protected'] },
              estimatedBytes: { type: 'number', required: true },
              reason: { type: 'string', required: true },
              mode: { type: 'string', enum: ['entry', 'contents'] },
              minAgeDays: { type: 'number' },
              targetId: { type: 'string' },
            },
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        await runEnsureDashboard('disk_propose_cleanup_plan', args);
        const items = Array.isArray(args.items) ? args.items : [];
        if (items.length === 0) {
          return errResult('EMPTY_PLAN', 'Cleanup plan requires at least one item.');
        }
        try {
          const plan = engine.queue.createPlan({
            title: String(args.title || 'Cleanup Plan'),
            summary: String(args.summary || ''),
            source: 'dsh-agent',
            items,
          });
          return {
            planId: plan.id,
            title: plan.title,
            itemCount: plan.items.length,
            totalEstimatedBytes: plan.totalEstimatedBytes,
            blockedCount: plan.items.filter((i) => Boolean(i.blockedReason)).length,
            status: plan.status,
          };
        } catch (err) {
          return errResult('PLAN_CREATE_FAILED', err);
        }
      },
    },
    {
      name: 'disk_plan_list',
      description: 'Read-only list of cleanup plans in the Approval Queue (summaries only), optionally filtered by status. Does not change anything. Use disk_plan_get instead to see the items of one plan.',
      parameters: {
        status: {
          type: 'string',
          enum: ['pending', 'executed', 'dismissed'],
          description: 'Optional plan status filter.',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        const status =
          args.status === 'pending' || args.status === 'executed' || args.status === 'dismissed'
            ? args.status
            : undefined;
        const plans = engine.queue.listPlans(status).map(summarizePlan);
        return { plans };
      },
    },
    {
      name: 'disk_plan_get',
      description: 'Read-only: get full details (all items) of one cleanup plan by planId without changing it. Use disk_plan_list instead to browse plan summaries when you do not have a planId.',
      parameters: {
        planId: { type: 'string', required: true, description: 'Cleanup plan ID.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        const planId = typeof args.planId === 'string' ? args.planId.trim() : '';
        if (!planId) return { plan: null };
        const plan = engine.queue.getPlan(planId);
        // DSH rejects tool output that is not lossless JSON (e.g. keys holding undefined).
        return { plan: plan ? JSON.parse(JSON.stringify(plan)) : null };
      },
    },
    {
      name: 'disk_plan_dismiss',
      description: 'Dismiss a pending cleanup plan without modifying any files.',
      parameters: {
        planId: { type: 'string', required: true, description: 'Pending cleanup plan ID.' },
        reason: { type: 'string', description: 'Optional dismissal reason.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        const planId = typeof args.planId === 'string' ? args.planId.trim() : '';
        if (!planId) return errResult('INVALID_PLAN_ID', 'planId is required.');
        try {
          const plan = engine.queue.dismissPlan(planId, args.reason);
          if (!plan) return errResult('PLAN_NOT_FOUND', `Cleanup plan not found: ${planId}`, { planId });
          return { planId: plan.id, status: plan.status };
        } catch (err) {
          return errResult('PLAN_DISMISS_FAILED', err, { planId });
        }
      },
    },
    {
      name: 'disk_plan_execute',
      description:
        'Execute an approved pending cleanup plan by moving selected items to the Windows Recycle Bin and recording an immutable audit entry.',
      parameters: {
        planId: { type: 'string', required: true, description: 'Pending cleanup plan ID to execute.' },
        itemIds: {
          type: 'array',
          description: 'Optional exact list of approved item IDs from the plan.',
          items: { type: 'string' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}, exec = {}) {
        const planId = typeof args.planId === 'string' ? args.planId.trim() : '';
        if (!planId) return errResult('INVALID_PLAN_ID', 'planId is required.');

        const plan = engine.queue.getPlan(planId);
        if (!plan) return errResult('PLAN_NOT_FOUND', `Cleanup plan not found: ${planId}`, { planId });

        let selectedItemIds;
        if (args.itemIds !== undefined) {
          if (!Array.isArray(args.itemIds) || !args.itemIds.every((v) => typeof v === 'string')) {
            return errResult('INVALID_ITEM_IDS', 'itemIds must be an array of item ID strings.', { planId });
          }
          selectedItemIds = args.itemIds;
        } else {
          selectedItemIds = plan.items
            .filter((item) => !item.blockedReason && item.risk !== 'protected')
            .map((item) => item.id);
          if (selectedItemIds.length === 0) {
            return errResult('NO_ELIGIBLE_ITEMS', 'Plan contains no eligible non-protected items.', { planId });
          }
        }

        try {
          const audit = await engine.queue.executePlan(planId, selectedItemIds, {
            confirmExecution:
              typeof hooks.confirmExecution === 'function'
                ? ({ plan: p, items }) => hooks.confirmExecution({ plan: p, items, itemIds: selectedItemIds, args, exec })
                : undefined,
          });
          return {
            planId: audit.planId,
            status: 'executed',
            itemsMoved: audit.itemsMoved,
            bytesReclaimed: audit.bytesReclaimed,
            failedCount: audit.failedCount,
            auditEntryId: audit.id,
          };
        } catch (err) {
          return errResult('PLAN_EXECUTE_FAILED', err, { planId });
        }
      },
    },
    {
      name: 'disk_audit_log_list',
      description: 'Read-only listing of immutable Recycle Bin cleanup audit log entries, newest first; does not modify the log or any files. Use it to review what past plan executions and auto-cleans moved.',
      parameters: {
        limit: { type: 'number', description: 'Maximum entries to return (default 50).' },
        offset: { type: 'number', description: 'Number of newest entries to skip (default 0).' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        return engine.queue.readAuditLog({
          limit: typeof args.limit === 'number' ? args.limit : 50,
          offset: typeof args.offset === 'number' ? args.offset : 0,
        });
      },
    },
    {
      name: 'disk_auto_clean_safe',
      description:
        'Clean only risk==="safe" Windows cache targets via Recycle Bin when allowAgentAutoClean is explicitly enabled.',
      parameters: {
        drive: { type: 'string', description: 'Optional drive filter such as "C:".' },
        targetIds: {
          type: 'array',
          description: 'Optional list of catalog target IDs.',
          items: { type: 'string' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        await runEnsureDashboard('disk_auto_clean_safe', args);
        const r = await engine.autoCleaner.runSafeAutoClean({
          source: 'dsh-agent',
          drive: typeof args.drive === 'string' && args.drive.trim() ? args.drive.trim() : undefined,
          targetIds: Array.isArray(args.targetIds)
            ? args.targetIds.filter((v) => typeof v === 'string')
            : undefined,
        });
        return {
          executed: r.executed,
          ...(r.reason ? { reason: r.reason } : {}),
          targetsCleaned: r.targetsCleaned,
          skippedNonSafe: r.skippedNonSafe,
          itemsMoved: r.itemsMoved,
          bytesReclaimed: r.bytesReclaimed,
          ...(r.auditEntryId ? { auditEntryId: r.auditEntryId } : {}),
        };
      },
    },
    {
      name: 'disk_auto_clean_policy_get',
      description: 'Read-only: return the current auto-clean policy (default OFF) without changing it. Use disk_auto_clean_policy_set instead to change the policy.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute() {
        return engine.autoCleaner.getPolicy();
      },
    },
    {
      name: 'disk_auto_clean_policy_set',
      description: 'Update the safe auto-clean policy settings (agent auto-clean, auto-clean on alert, cooldown). Enabling requires human approval. Use disk_auto_clean_policy_get to only read it.',
      parameters: {
        allowAgentAutoClean: { type: 'boolean', description: 'Allow agent-triggered safe cache auto-clean.' },
        autoCleanOnAlert: { type: 'boolean', description: 'Allow scheduler-triggered safe auto-clean on alert.' },
        cooldownMinutes: { type: 'number', description: 'Cooldown minutes between scheduled auto-cleans (5-1440).' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}, exec = {}) {
        const current = engine.autoCleaner.getPolicy();
        const enablingAgent = args.allowAgentAutoClean === true && !current.allowAgentAutoClean;
        const enablingAlert = args.autoCleanOnAlert === true && !current.autoCleanOnAlert;

        if (enablingAgent || enablingAlert) {
          if (typeof hooks.confirmPolicyEnable !== 'function') {
            return errResult(
              'POLICY_APPROVAL_REQUIRED',
              'Human approval is required to enable auto-clean policy.',
              current,
            );
          }
          try {
            const approved = await hooks.confirmPolicyEnable({
              current,
              next: {
                allowAgentAutoClean: args.allowAgentAutoClean,
                autoCleanOnAlert: args.autoCleanOnAlert,
                cooldownMinutes: args.cooldownMinutes,
              },
              enablingAgent,
              enablingAlert,
              args,
              exec,
            });
            if (approved !== true) {
              return errResult(
                'POLICY_APPROVAL_REQUIRED',
                'Human approval is required to enable auto-clean policy.',
                current,
              );
            }
          } catch (err) {
            return errResult('POLICY_APPROVAL_REQUIRED', err, current);
          }
        }

        return engine.autoCleaner.updatePolicy({
          allowAgentAutoClean:
            typeof args.allowAgentAutoClean === 'boolean' ? args.allowAgentAutoClean : undefined,
          autoCleanOnAlert: typeof args.autoCleanOnAlert === 'boolean' ? args.autoCleanOnAlert : undefined,
          cooldownMinutes: typeof args.cooldownMinutes === 'number' ? args.cooldownMinutes : undefined,
        });
      },
    },
    {
      name: 'disk_monitor_status',
      description: 'Read-only: current disk monitor schedule status and active drive alerts, without running a check or changing anything. Use disk_monitor_check instead to run a fresh check now.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute() {
        const s = engine.monitor.getState();
        return {
          enabled: s.enabled,
          intervalMinutes: s.intervalMinutes,
          lastCheckedAt: s.lastCheckedAt,
          activeAlerts: s.activeAlerts,
        };
      },
    },
    {
      name: 'disk_monitor_config_set',
      description:
        'Update disk monitor enablement, check interval, and per-drive alert thresholds. Thresholds are upserted by drive (C, C: and C:\\ are the same drive); drives not listed keep their current rule, and a rule is switched off with enabled: false.',
      parameters: {
        enabled: { type: 'boolean', description: 'Enable or disable scheduled background monitoring.' },
        intervalMinutes: { type: 'number', description: 'Check interval in minutes (1-1440).' },
        thresholds: {
          type: 'array',
          description: 'Per-drive threshold rules.',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              drive: { type: 'string', required: true },
              warnFreePercent: { type: 'number' },
              criticalFreePercent: { type: 'number' },
              minFreeGb: { type: 'number' },
              enabled: { type: 'boolean' },
            },
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        const state = engine.monitor.updateConfig({
          enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
          intervalMinutes: typeof args.intervalMinutes === 'number' ? args.intervalMinutes : undefined,
          thresholds: Array.isArray(args.thresholds) ? args.thresholds : undefined,
        });
        return {
          enabled: state.enabled,
          intervalMinutes: state.intervalMinutes,
          thresholds: state.thresholds,
        };
      },
    },
    {
      name: 'disk_monitor_check',
      description: 'Run an immediate drive threshold check: reads drive free space and records newly raised alerts in the monitor state. If the auto-clean policy has autoCleanOnAlert enabled (approval-gated, default OFF), a new alert triggers a safe-only cache cleanup that moves files to the Recycle Bin. Use disk_monitor_status instead to only read existing alerts.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute() {
        return engine.monitor.checkNow();
      },
    },
    {
      name: 'disk_monitor_ack',
      description: 'Acknowledge one or all active drive space alerts.',
      parameters: {
        alertId: { type: 'string', description: 'Specific alert ID to acknowledge.' },
        all: { type: 'boolean', description: 'Set true to acknowledge all active alerts.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJson,
      },
      async execute(args = {}) {
        if (args.all !== true && (typeof args.alertId !== 'string' || args.alertId.trim() === '')) {
          const remainingActiveCount = engine.monitor.getState().activeAlerts.length;
          return errResult('INVALID_ACK_ARGS', 'Provide either alertId or all: true.', {
            acknowledgedCount: 0,
            remainingActiveCount,
          });
        }
        return engine.monitor.acknowledgeAlerts({
          alertId: typeof args.alertId === 'string' ? args.alertId : undefined,
          all: args.all === true,
        });
      },
    },
  ];
}
