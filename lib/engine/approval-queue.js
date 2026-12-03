import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appendLegacyCleanerHistory, invalidateDiskAudit } from './cleaner-core/adapter.js';
import { validateCleanupPath } from './path-guard.js';
import { moveToRecycleBin } from './recycle-bin.js';
import { getProtectedRoots, resolveLegacyHistoryDir, resolveStateDir } from './state-paths.js';

function normalizeRisk(rawRisk) {
  if (rawRisk === 'safe') return 'safe';
  if (rawRisk === 'protected') return 'protected';
  return 'review';
}

function captureIdentitySync(targetPath) {
  try {
    const st = fs.lstatSync(targetPath, { bigint: true });
    if (st.isSymbolicLink()) return null;
    const kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    if (kind === 'other') return null;
    return {
      dev: st.dev.toString(),
      ino: st.ino.toString(),
      kind,
      birthtimeMs: Number(st.birthtimeMs),
    };
  } catch {
    return null;
  }
}

export class ApprovalQueueStore {
  constructor(options = {}) {
    this.options = typeof options === 'string' ? { stateDir: options } : options;
    this.stateDir = resolveStateDir(this.options);
    this.legacyHistoryDir = resolveLegacyHistoryDir({ ...this.options, stateDir: this.stateDir });
    this.protectedRoots = getProtectedRoots({
      ...this.options,
      stateDir: this.stateDir,
      legacyHistoryDir: this.legacyHistoryDir,
    });
    this.plansFile = path.join(this.stateDir, 'approval-queue.json');
    this.auditFile = path.join(this.stateDir, 'audit-log.jsonl');
    this.recycleFn = this.options.recycleFn;
    this.plans = [];
    this.listeners = new Set();

    fs.mkdirSync(this.stateDir, { recursive: true });
    this.load();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(type, payload) {
    for (const fn of this.listeners) {
      try {
        fn({ type, payload });
      } catch {
        // isolate subscriber errors
      }
    }
  }

  load() {
    try {
      if (fs.existsSync(this.plansFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.plansFile, 'utf8'));
        if (Array.isArray(parsed)) this.plans = parsed;
      }
    } catch {
      this.plans = [];
    }
  }

  save() {
    const tmp = `${this.plansFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.plans, null, 2), 'utf8');
    fs.renameSync(tmp, this.plansFile);
  }

  listPlans(status) {
    const filtered = status ? this.plans.filter((p) => p.status === status) : this.plans;
    return [...filtered].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getPlan(id) {
    return this.plans.find((p) => p.id === id) ?? null;
  }

  createPlan(input) {
    if (!input || !Array.isArray(input.items) || input.items.length === 0) {
      throw new Error('Cleanup plan requires at least one item.');
    }

    const items = input.items.map((raw) => {
      const check = validateCleanupPath(raw.path, {
        ...this.options,
        protectedRoots: this.protectedRoots,
      });
      const effectiveRisk = check.allowed ? normalizeRisk(raw.risk) : 'protected';
      const identity = check.allowed ? captureIdentitySync(check.normalized) : null;
      return {
        id: crypto.randomUUID(),
        label: raw.label || path.basename(raw.path || '') || String(raw.path || ''),
        path: check.normalized || String(raw.path || ''),
        category: raw.category || 'custom',
        risk: effectiveRisk,
        estimatedBytes: Math.max(0, Number(raw.estimatedBytes) || 0),
        reason: String(raw.reason || ''),
        mode: raw.mode === 'contents' ? 'contents' : 'entry',
        ...(typeof raw.minAgeDays === 'number' ? { minAgeDays: raw.minAgeDays } : {}),
        ...(typeof raw.targetId === 'string' ? { targetId: raw.targetId } : {}),
        ...(check.allowed ? {} : { blockedReason: check.reason }),
        selectedByDefault: check.allowed && effectiveRisk === 'safe',
        ...(identity ? { identity } : {}),
      };
    });

    const plan = {
      id: `plan-${crypto.randomUUID().slice(0, 8)}`,
      title: String(input.title || 'Cleanup Plan'),
      summary: String(input.summary || ''),
      source: input.source === 'ui' ? 'ui' : 'dsh-agent',
      ...(typeof input.agentSessionId === 'string' ? { agentSessionId: input.agentSessionId } : {}),
      createdAt: new Date().toISOString(),
      status: 'pending',
      totalEstimatedBytes: items
        .filter((i) => !i.blockedReason)
        .reduce((sum, i) => sum + i.estimatedBytes, 0),
      items,
    };

    this.plans.unshift(plan);
    if (this.plans.length > 60) this.plans = this.plans.slice(0, 60);
    this.save();
    this.emit('plan.created', plan);
    return plan;
  }

  dismissPlan(planId, reason) {
    const plan = this.plans.find((p) => p.id === planId);
    if (!plan) return null;
    if (plan.status === 'executed') {
      throw new Error(`Plan ${planId} is already executed and cannot be dismissed.`);
    }
    if (plan.status === 'pending') {
      plan.status = 'dismissed';
      plan.dismissedAt = new Date().toISOString();
      if (typeof reason === 'string' && reason.trim() !== '') {
        plan.dismissReason = reason.trim();
      }
      this.save();
      this.emit('plan.updated', plan);
    }
    return plan;
  }

  async executePlan(planId, selectedItemIds, execOptions = {}) {
    const plan = this.plans.find((p) => p.id === planId);
    if (!plan) {
      throw new Error(`Cleanup plan not found: ${planId}`);
    }
    if (plan.status !== 'pending') {
      throw new Error(`Plan ${planId} is in "${plan.status}" state and cannot be executed.`);
    }
    if (!Array.isArray(selectedItemIds) || selectedItemIds.length === 0) {
      throw new Error('Exact itemIds array with at least one item is required for execution.');
    }

    const byId = new Map(plan.items.map((item) => [item.id, item]));
    const uniqueIds = [...new Set(selectedItemIds)];
    const unknownIds = uniqueIds.filter((id) => !byId.has(id));
    if (unknownIds.length > 0) {
      throw new Error(`Unknown plan item id(s): ${unknownIds.join(', ')}`);
    }

    const chosen = uniqueIds.map((id) => byId.get(id));
    const blocked = chosen.filter((item) => item.risk === 'protected' || item.blockedReason);
    if (blocked.length > 0) {
      throw new Error(`Execution blocked: ${blocked.length} item(s) are protected (${blocked[0].path}).`);
    }

    if (typeof execOptions.confirmExecution !== 'function') {
      throw new Error('Human approval is required before executing cleanup plan.');
    }
    const approved = await execOptions.confirmExecution({ plan, items: chosen });
    if (approved !== true) {
      throw new Error('Human approval is required before executing cleanup plan.');
    }

    const rawOutcomes = await moveToRecycleBin(
      chosen.map((item) => ({
        path: item.path,
        mode: item.mode,
        minAgeDays: item.minAgeDays,
        expectedIdentity: item.identity ?? null,
      })),
      {
        ...this.options,
        protectedRoots: this.protectedRoots,
        recycleFn: execOptions.recycleFn ?? this.recycleFn,
      },
    );

    const outcomes = rawOutcomes.map((o, idx) => ({
      ...o,
      itemId: chosen[idx]?.id,
      label: chosen[idx]?.label ?? path.basename(o.path),
      category: chosen[idx]?.category ?? 'custom',
    }));

    const bytesReclaimed = outcomes.reduce((sum, o) => sum + o.bytesReclaimed, 0);
    const itemsMoved = outcomes.reduce((sum, o) => sum + o.itemsMoved, 0);
    const succeededCount = outcomes.filter((o) => o.ok).length;
    const failedCount = outcomes.length - succeededCount;

    const entry = {
      id: `audit-${crypto.randomUUID().slice(0, 8)}`,
      planId: plan.id,
      planTitle: plan.title,
      source: plan.source,
      executedAt: new Date().toISOString(),
      action: 'recycle-bin',
      requestedCount: chosen.length,
      succeededCount,
      failedCount,
      bytesReclaimed,
      itemsMoved,
      outcomes,
    };

    plan.status = 'executed';
    plan.executedAt = entry.executedAt;
    plan.executionResult = entry;
    this.save();

    fs.appendFileSync(this.auditFile, `${JSON.stringify(entry)}\n`, 'utf8');
    invalidateDiskAudit();

    const targetIds = chosen.map((c) => c.targetId).filter(Boolean);
    if (targetIds.length > 0) {
      appendLegacyCleanerHistory(
        {
          at: entry.executedAt,
          bytes: bytesReclaimed,
          files: itemsMoved,
          failed: failedCount,
          ids: [...new Set(targetIds)],
          source: plan.source,
        },
        { legacyHistoryDir: this.legacyHistoryDir },
      );
    }

    this.emit('plan.executed', { plan, audit: entry });
    return entry;
  }

  recordDirectAudit(entry) {
    fs.appendFileSync(this.auditFile, `${JSON.stringify(entry)}\n`, 'utf8');
    this.emit('plan.executed', { plan: null, audit: entry });
  }

  readAuditLog(options = {}) {
    const limit = typeof options === 'number' ? options : Math.max(1, Math.min(Number(options.limit ?? 50) || 50, 500));
    const offset = typeof options === 'number' ? 0 : Math.max(0, Number(options.offset ?? 0) || 0);

    if (!fs.existsSync(this.auditFile)) {
      return { total: 0, entries: [] };
    }
    const lines = fs
      .readFileSync(this.auditFile, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '');

    const all = [];
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object') all.push(parsed);
      } catch {
        // skip corrupt line
      }
    }
    return {
      total: all.length,
      entries: all.slice(offset, offset + limit),
    };
  }
}
