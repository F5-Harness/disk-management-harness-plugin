---
name: disk-monitoring
description: Configure per-drive free-space thresholds, check active alerts, and acknowledge notifications safely. Use when the user asks to set low-space thresholds, check disk alerts, or acknowledge a drive alert.
---

# Disk Monitoring & Alerts Workflow

1. **Start Live Dashboard**: Call `disk_dashboard_start` so threshold alerts and drive status remain visible at `http://127.0.0.1:1202`.
2. **Inspect & Configure**: Use `disk_monitor_status` to view current monitoring state and `disk_monitor_config_set` (`{ enabled, intervalMinutes, thresholds }`) to set drive alert rules.
3. **Evaluate & Acknowledge**: Run `disk_monitor_check` to evaluate current drive usage and surface `newAlerts`; clear resolved or reviewed alerts with `disk_monitor_ack` (`{ alertId, all }`).
4. **Default-OFF Alert Auto-Clean**: `autoCleanOnAlert` defaults to `false`. Do not trigger automatic cleanup on alerts unless the user explicitly enabled it in policy.
