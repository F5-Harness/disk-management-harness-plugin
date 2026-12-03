import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDrives } from './cleaner-core/adapter.js';
import { resolveStateDir } from './state-paths.js';

/**
 * Canonical drive key matching `getDrives()` roots: `C`, `c:`, `C:/` and `C:\` all become `C:\`.
 * Anything that is not a bare drive letter is returned trimmed and unchanged.
 */
export function normalizeDriveRoot(raw) {
  const text = String(raw ?? '').trim();
  const match = /^([A-Za-z])(?::[\\/]*)?$/.exec(text);
  return match ? `${match[1].toUpperCase()}:\\` : text;
}

const sameDrive = (a, b) => normalizeDriveRoot(a).toLowerCase() === normalizeDriveRoot(b).toLowerCase();

/** Upsert incoming rules into the current ones by drive; drives not mentioned keep their rule. */
function mergeThresholds(current, incoming) {
  const merged = current.map(normalizeThreshold);
  for (const rule of incoming.map(normalizeThreshold)) {
    const index = merged.findIndex((r) => sameDrive(r.drive, rule.drive));
    if (index === -1) merged.push(rule);
    else merged[index] = rule;
  }
  return merged;
}

function normalizeThreshold(raw) {
  return {
    drive: normalizeDriveRoot(raw?.drive || 'C:\\'),
    warnFreePercent: Number(raw?.warnFreePercent ?? 15),
    criticalFreePercent: Number(raw?.criticalFreePercent ?? 8),
    minFreeGb: Number(raw?.minFreeGb ?? 20),
    enabled: raw?.enabled !== false,
  };
}

export class DiskMonitorScheduler {
  constructor(options = {}) {
    this.options = typeof options === 'string' ? { stateDir: options } : options;
    this.stateDir = resolveStateDir(this.options);
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.filePath = path.join(this.stateDir, 'monitor-config.json');
    this.getDrivesFn = this.options.getDrives ?? getDrives;
    this.alerts = [];
    this.lastCheckedAt = null;
    this.nextCheckAt = null;
    this.latestDrives = [];
    this.timer = null;
    this.listeners = new Set();
    this.config = this.defaultConfig();
    this.load();
  }

  defaultConfig() {
    const detected = this.getDrivesFn();
    return {
      enabled: false,
      intervalMinutes: 30,
      thresholds: detected.map((d) => ({
        drive: d.root,
        warnFreePercent: 15,
        criticalFreePercent: 8,
        minFreeGb: 20,
        enabled: true,
      })),
    };
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed.config) {
          const rawThresholds = Array.isArray(parsed.config.thresholds)
            ? parsed.config.thresholds
            : Array.isArray(parsed.config.rules)
              ? parsed.config.rules
              : this.config.thresholds;
          this.config = {
            enabled: parsed.config.enabled === true,
            intervalMinutes: Math.max(1, Math.min(1440, Number(parsed.config.intervalMinutes ?? 30) || 30)),
            thresholds: rawThresholds.map(normalizeThreshold),
          };
        }
        if (Array.isArray(parsed.alerts)) this.alerts = parsed.alerts;
        if (typeof parsed.lastCheckedAt === 'string') this.lastCheckedAt = parsed.lastCheckedAt;
      }
    } catch {
      // keep default OFF config
    }
    this.latestDrives = this.getDrivesFn();
  }

  save() {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          config: this.config,
          lastCheckedAt: this.lastCheckedAt,
          alerts: this.alerts.slice(0, 60),
        },
        null,
        2,
      ),
      'utf8',
    );
    fs.renameSync(tmp, this.filePath);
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

  start() {
    this.scheduleNext();
    if (this.config.enabled) {
      this.checkNow();
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.nextCheckAt = null;
  }

  scheduleNext() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.config.enabled) {
      this.nextCheckAt = null;
      return;
    }
    const ms = Math.max(1, this.config.intervalMinutes) * 60 * 1000;
    this.nextCheckAt = new Date(Date.now() + ms).toISOString();
    this.timer = setInterval(() => {
      this.checkNow();
      this.nextCheckAt = new Date(Date.now() + ms).toISOString();
    }, ms);
    this.timer.unref();
  }

  getState() {
    const activeAlerts = this.alerts.filter((a) => !a.acknowledged);
    return {
      enabled: this.config.enabled,
      intervalMinutes: this.config.intervalMinutes,
      thresholds: this.config.thresholds,
      config: this.config,
      lastCheckedAt: this.lastCheckedAt,
      nextCheckAt: this.nextCheckAt,
      latestDrives: this.latestDrives,
      alerts: this.alerts,
      activeAlerts,
    };
  }

  updateConfig(next = {}) {
    const incomingThresholds = Array.isArray(next.thresholds)
      ? next.thresholds
      : Array.isArray(next.rules)
        ? next.rules
        : [];

    this.config = {
      enabled: typeof next.enabled === 'boolean' ? next.enabled : this.config.enabled,
      intervalMinutes: Math.max(1, Math.min(1440, Number(next.intervalMinutes ?? this.config.intervalMinutes) || 30)),
      thresholds: mergeThresholds(this.config.thresholds, incomingThresholds),
    };
    this.save();
    this.scheduleNext();
    this.emit('monitor.updated', this.getState());
    return this.getState();
  }

  acknowledgeAlerts({ alertId, all } = {}) {
    let acknowledgedCount = 0;
    if (all === true) {
      for (const a of this.alerts) {
        if (!a.acknowledged) {
          a.acknowledged = true;
          acknowledgedCount += 1;
        }
      }
    } else if (typeof alertId === 'string' && alertId.trim() !== '') {
      const alert = this.alerts.find((a) => a.id === alertId.trim());
      if (alert && !alert.acknowledged) {
        alert.acknowledged = true;
        acknowledgedCount = 1;
      }
    }
    if (acknowledgedCount > 0) {
      this.save();
      this.emit('monitor.updated', this.getState());
    }
    const remainingActiveCount = this.alerts.filter((a) => !a.acknowledged).length;
    return { acknowledgedCount, remainingActiveCount };
  }

  checkNow() {
    const currentDrives = this.getDrivesFn();
    this.latestDrives = currentDrives;
    const checkedAt = new Date().toISOString();
    this.lastCheckedAt = checkedAt;
    const newAlerts = [];

    for (const d of currentDrives) {
      const rule = this.config.thresholds.find(
        (r) => r.enabled && sameDrive(r.drive, d.root),
      );
      if (!rule) continue;

      const freePercent = d.total > 0 ? (d.free / d.total) * 100 : 100;
      const freeGb = d.free / 1024 ** 3;
      let severity = null;

      if (freePercent <= rule.criticalFreePercent || freeGb <= rule.minFreeGb / 2) {
        severity = 'critical';
      } else if (freePercent <= rule.warnFreePercent || freeGb <= rule.minFreeGb) {
        severity = 'warning';
      }

      if (severity) {
        const recent = this.alerts.find(
          (a) =>
            !a.acknowledged &&
            sameDrive(a.drive, d.root) &&
            a.severity === severity &&
            Date.now() - Date.parse(a.at) < 15 * 60 * 1000,
        );
        if (!recent) {
          const alert = {
            id: `alert-${crypto.randomUUID().slice(0, 8)}`,
            at: checkedAt,
            drive: d.root,
            severity,
            freeBytes: d.free,
            totalBytes: d.total,
            freePercent: Number(freePercent.toFixed(1)),
            message:
              severity === 'critical'
                ? `Drive ${d.root} critically low: ${freeGb.toFixed(1)} GB (${freePercent.toFixed(1)}%) free.`
                : `Drive ${d.root} below warning threshold: ${freeGb.toFixed(1)} GB (${freePercent.toFixed(1)}%) free.`,
            acknowledged: false,
          };
          this.alerts.unshift(alert);
          newAlerts.push(alert);
        }
      }
    }

    if (this.alerts.length > 60) this.alerts = this.alerts.slice(0, 60);
    this.save();
    this.emit('monitor.checked', { state: this.getState(), newAlerts });
    return { checkedAt, drives: currentDrives, newAlerts };
  }
}
