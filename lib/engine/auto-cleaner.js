import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  appendLegacyCleanerHistory,
  invalidateDiskAudit,
  scanCacheTargets,
} from './cleaner-core/adapter.js';
import { moveToRecycleBin } from './recycle-bin.js';
import { getProtectedRoots, resolveLegacyHistoryDir, resolveStateDir } from './state-paths.js';

export const DEFAULT_AUTO_CLEAN_POLICY = Object.freeze({
  allowAgentAutoClean: false,
  autoCleanOnAlert: false,
  cooldownMinutes: 60,
  lastAutoCleanAt: null,
});

export class SafeAutoCleaner {
  constructor(options = {}, queue) {
    this.options = typeof options === 'string' ? { stateDir: options } : options;
    this.stateDir = resolveStateDir(this.options);
    this.legacyHistoryDir = resolveLegacyHistoryDir({ ...this.options, stateDir: this.stateDir });
    this.protectedRoots = getProtectedRoots({
      ...this.options,
      stateDir: this.stateDir,
      legacyHistoryDir: this.legacyHistoryDir,
    });
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.policyFile = path.join(this.stateDir, 'auto-clean-policy.json');
    this.queue = queue;
    this.policy = { ...DEFAULT_AUTO_CLEAN_POLICY };
    this.lastByDrive = new Map();
    this.listeners = new Set();
    this.recycleFn = this.options.recycleFn;
    this.scanCacheFn = this.options.scanCacheTargets ?? ((ids, drive) => scanCacheTargets(ids, drive, this.options));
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
        // ignore
      }
    }
  }

  load() {
    try {
      if (fs.existsSync(this.policyFile)) {
        const raw = JSON.parse(fs.readFileSync(this.policyFile, 'utf8'));
        this.policy = {
          allowAgentAutoClean: raw.allowAgentAutoClean === true,
          autoCleanOnAlert: raw.autoCleanOnAlert === true,
          cooldownMinutes: Math.max(5, Math.min(1440, Number(raw.cooldownMinutes ?? 60) || 60)),
          lastAutoCleanAt: typeof raw.lastAutoCleanAt === 'string' ? raw.lastAutoCleanAt : null,
        };
      }
    } catch {
      this.policy = { ...DEFAULT_AUTO_CLEAN_POLICY };
    }
  }

  save() {
    const tmp = `${this.policyFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.policy, null, 2), 'utf8');
    fs.renameSync(tmp, this.policyFile);
  }

  getPolicy() {
    return { ...this.policy };
  }

  updatePolicy(patch = {}) {
    this.policy = {
      allowAgentAutoClean:
        typeof patch.allowAgentAutoClean === 'boolean' ? patch.allowAgentAutoClean : this.policy.allowAgentAutoClean,
      autoCleanOnAlert:
        typeof patch.autoCleanOnAlert === 'boolean' ? patch.autoCleanOnAlert : this.policy.autoCleanOnAlert,
      cooldownMinutes: Math.max(
        5,
        Math.min(1440, Number(patch.cooldownMinutes ?? this.policy.cooldownMinutes) || 60),
      ),
      lastAutoCleanAt: this.policy.lastAutoCleanAt,
    };
    this.save();
    this.emit('autoclean.policy', this.getPolicy());
    return this.getPolicy();
  }

  async runSafeAutoClean(req = {}) {
    const source = req.source || 'dsh-agent';

    if (source === 'dsh-agent' && !this.policy.allowAgentAutoClean) {
      return {
        executed: false,
        reason:
          'Agent auto-clean is disabled by default (allowAgentAutoClean: false). Enable it via disk_auto_clean_policy_set or propose a plan with disk_propose_cleanup_plan.',
        targetsConsidered: 0,
        targetsCleaned: [],
        skippedNonSafe: [],
        bytesReclaimed: 0,
        itemsMoved: 0,
        failedCount: 0,
      };
    }

    if (source === 'scheduler') {
      if (!this.policy.autoCleanOnAlert) {
        return {
          executed: false,
          reason: 'Scheduled auto-clean on alert is disabled (autoCleanOnAlert: false).',
          targetsConsidered: 0,
          targetsCleaned: [],
          skippedNonSafe: [],
          bytesReclaimed: 0,
          itemsMoved: 0,
          failedCount: 0,
        };
      }
      const key = (req.drive || 'ALL').toUpperCase();
      const prev = this.lastByDrive.get(key) ?? 0;
      const cooldownMs = this.policy.cooldownMinutes * 60 * 1000;
      if (Date.now() - prev < cooldownMs) {
        return {
          executed: false,
          reason: `Cooldown active (${this.policy.cooldownMinutes} min) for drive ${key}.`,
          targetsConsidered: 0,
          targetsCleaned: [],
          skippedNonSafe: [],
          bytesReclaimed: 0,
          itemsMoved: 0,
          failedCount: 0,
        };
      }
    }

    const scanned = await this.scanCacheFn(req.targetIds, req.drive);
    const skippedNonSafe = [];
    const safeTargets = [];

    for (const t of scanned) {
      if (t.risk !== 'safe') {
        if (req.targetIds?.includes(t.id)) skippedNonSafe.push(t.id);
        continue;
      }
      if ((t.bytes ?? 0) > 0 && Array.isArray(t.paths) && t.paths.length > 0) {
        safeTargets.push(t);
      }
    }

    if (safeTargets.length === 0) {
      return {
        executed: true,
        reason: 'No eligible safe Windows cache targets with reclaimable files found.',
        targetsConsidered: scanned.length,
        targetsCleaned: [],
        skippedNonSafe,
        bytesReclaimed: 0,
        itemsMoved: 0,
        failedCount: 0,
      };
    }

    const recycleRequests = [];
    for (const target of safeTargets) {
      for (const p of target.paths) {
        recycleRequests.push({
          path: p,
          mode: 'contents',
          minAgeDays: target.minAgeDays ?? 0,
          targetId: target.id,
          label: `${target.id} (${path.basename(p) || p})`,
        });
      }
    }

    const rawOutcomes = await moveToRecycleBin(
      recycleRequests.map((r) => ({ path: r.path, mode: r.mode, minAgeDays: r.minAgeDays })),
      {
        ...this.options,
        protectedRoots: this.protectedRoots,
        recycleFn: req.recycleFn ?? this.recycleFn,
      },
    );

    const outcomes = rawOutcomes.map((o, idx) => ({
      ...o,
      label: recycleRequests[idx]?.label ?? path.basename(o.path),
      category: 'cache',
    }));

    const bytesReclaimed = outcomes.reduce((s, o) => s + o.bytesReclaimed, 0);
    const itemsMoved = outcomes.reduce((s, o) => s + o.itemsMoved, 0);
    const succeededCount = outcomes.filter((o) => o.ok).length;
    const failedCount = outcomes.length - succeededCount;
    const targetsCleaned = [...new Set(safeTargets.map((t) => t.id))];
    const executedAt = new Date().toISOString();

    const auditEntry = {
      id: `audit-${crypto.randomUUID().slice(0, 8)}`,
      planId: `autoclean-${crypto.randomUUID().slice(0, 6)}`,
      planTitle:
        source === 'scheduler'
          ? `Scheduled safe auto-clean (${req.drive || 'all drives'})`
          : source === 'dsh-agent'
            ? `DSH agent safe auto-clean (${targetsCleaned.length} targets)`
            : `Manual safe auto-clean (${targetsCleaned.length} targets)`,
      source,
      executedAt,
      action: 'recycle-bin',
      requestedCount: outcomes.length,
      succeededCount,
      failedCount,
      bytesReclaimed,
      itemsMoved,
      outcomes,
    };

    this.queue.recordDirectAudit(auditEntry);
    invalidateDiskAudit();
    appendLegacyCleanerHistory(
      {
        at: executedAt,
        bytes: bytesReclaimed,
        files: itemsMoved,
        failed: failedCount,
        ids: targetsCleaned,
        source,
      },
      { legacyHistoryDir: this.legacyHistoryDir },
    );

    this.policy.lastAutoCleanAt = executedAt;
    this.save();
    if (source === 'scheduler') {
      this.lastByDrive.set((req.drive || 'ALL').toUpperCase(), Date.now());
    }

    const result = {
      executed: true,
      targetsConsidered: scanned.length,
      targetsCleaned,
      skippedNonSafe,
      bytesReclaimed,
      itemsMoved,
      failedCount,
      auditEntryId: auditEntry.id,
      auditEntry,
    };

    this.emit('autoclean.completed', result);
    return result;
  }
}
