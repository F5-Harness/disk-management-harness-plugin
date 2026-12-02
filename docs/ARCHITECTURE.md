# Architecture Contract — `disk-management-harness-plugin`

> **Implemented Status:** This document defines the runtime contract for the DeepSeek Harness (DSH) Cordis plugin bundle, referencing [`../disk-management-ai`](../disk-management-ai) as the behavioral source of truth. All 22 DSH tools (`disk_plugin_status` + 21 engine tools), 6 bundled workflow skills, fail-closed human approval gate, standalone Windows disk engine, and lazy-start live dashboard (`127.0.0.1:1202`) are implemented and verified.
>
> **Licensing Note:** Repository-wide licensing is currently undecided (private package). Ported `dsh-disk-cleaner` core modules (`catalog`, `audit`, `plan`, `history`) preserve upstream MIT attribution in `lib/engine/cleaner-core/LICENSE`.

---

## 1. DSH Bundle & Cordis Structure

- **Package (`package.json`):** ESM (`"type": "module"`), `"engines": { "node": ">=22", "dsh": ">=0.2.2-rc.5 <0.3.0" }`, `"exports"` exposing `"."`, `"./cordis.patch.yml"`, and `"./package.json"`, `"peerDependencies": { "@deepseek-ai/cordis": "^4.1.0", "@deepseek-ai/dsh-tools": ">=0.0.1-rc.1", "@deepseek-ai/dsh-skill": ">=0.0.1-rc.1" }`, and `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`.
- **Bundle Patch (`cordis.patch.yml`):** Inserts host plugin `disk-management-harness-plugin` with `inject: [tools, skills]` and default dashboard config (`127.0.0.1:1202`).
- **Lifecycle:** All tools (with mandatory DSH `output: { schema, render }`), skill provider registration (`ctx.skills.registerProvider`), engine store subscriptions, and local HTTP server handles are registered inside `ctx.effect(...)` so Cordis HMR/unload tears them down cleanly.

---

## 2. Tool Surface & JSON Contracts

All tools return structured JSON objects (and concise text/JSON content blocks for DSH `ctx.tools`).

### Scaffold & Dashboard
| Tool Name | Phase | Mode | JSON Input | JSON Output |
|---|---|---|---|---|
| `disk_plugin_status` | Implemented | Read-only | `{}` | `{ plugin, phase, ready, toolCount, skills, dashboard: { host, port, status, url, activeUrl, lifecycle }, safety }` |
| `disk_dashboard_start` | Implemented | Local UI | `{ reason?: string }` | `{ status: "started" \| "reused" \| "port_conflict", host: "127.0.0.1", port: 1202, url: string \| null, error?: string }` |

### Discovery & Analysis (Read-Only)
| Tool Name | Phase | Mode | JSON Input | JSON Output |
|---|---|---|---|---|
| `disk_overview` | 2+ | Read-only | `{}` | `{ drives: DriveInfo[], cacheTargetCount: number, dashboard?: DashboardStatus }` |
| `disk_cache_catalog` | 2+ | Read-only | `{ group?: string, risk?: "safe" \| "caution" }` | `{ targets: CacheCatalogTarget[] }` |
| `disk_cache_scan` | 2+ | Read-only | `{ drive?: string, ids?: string[] }` | `{ totalReclaimableBytes: number, targets: CacheScanItem[] }` |
| `disk_audit` | 2+ | Read-only | `{ force?: boolean }` | `{ areas: AuditArea[], largestApps: AppArea[], planSteps: AuditStep[] }` |
| `disk_tree_scan` | 2+ | Read-only | `{ path: string, maxEntries?: number }` | `{ root: string, totalBytes: number, totalFiles: number, children: TreeNode[], largestFiles: FileEntry[] }` |
| `disk_duplicate_scan` | 2+ | Read-only | `{ path: string, minSizeMb?: number }` | `{ root: string, groupCount: number, totalWastedBytes: number, duplicateGroups: DuplicateGroup[] }` |
| `disk_dev_artifacts_scan` | 2+ | Read-only | `{ path: string, maxDepth?: number }` | `{ root: string, totalBytes: number, artifacts: DevArtifact[] }` |

### Approval Queue & Plan Lifecycle
| Tool Name | Phase | Mode | JSON Input | JSON Output |
|---|---|---|---|---|
| `disk_propose_cleanup_plan` | 2+ | Dry-run queue | `{ title: string, summary: string, items: PlanItemInput[] }` | `{ planId: string, title: string, itemCount: number, totalEstimatedBytes: number, blockedCount: number, status: "pending" }` |
| `disk_plan_list` | 2+ | Read-only | `{ status?: "pending" \| "executed" \| "dismissed" }` | `{ plans: CleanupPlanSummary[] }` |
| `disk_plan_get` | 2+ | Read-only | `{ planId: string }` | `{ plan: CleanupPlan \| null }` |
| `disk_plan_dismiss` | 2+ | Queue write | `{ planId: string, reason?: string }` | `{ planId: string, status: "dismissed" }` |
| `disk_plan_execute` | 2+ | Approved write | `{ planId: string, itemIds?: string[] }` | `{ planId: string, status: "executed", itemsMoved: number, bytesReclaimed: number, failedCount: number, auditEntryId: string }` |

### Audit Log & Auto-Clean Policy
| Tool Name | Phase | Mode | JSON Input | JSON Output |
|---|---|---|---|---|
| `disk_audit_log_list` | 2+ | Read-only | `{ limit?: number, offset?: number }` | `{ total: number, entries: AuditLogEntry[] }` |
| `disk_auto_clean_safe` | 2+ | Safe-only write | `{ drive?: string, targetIds?: string[] }` | `{ executed: boolean, reason?: string, targetsCleaned: string[], skippedNonSafe: string[], itemsMoved: number, bytesReclaimed: number, auditEntryId?: string }` |
| `disk_auto_clean_policy_get` | 2+ | Read-only | `{}` | `{ allowAgentAutoClean: boolean, autoCleanOnAlert: boolean, cooldownMinutes: number, lastAutoCleanAt: string \| null }` |
| `disk_auto_clean_policy_set` | 2+ | Policy write | `{ allowAgentAutoClean?: boolean, autoCleanOnAlert?: boolean, cooldownMinutes?: number }` | `{ allowAgentAutoClean: boolean, autoCleanOnAlert: boolean, cooldownMinutes: number, lastAutoCleanAt: string \| null }` |

### Monitor & Alerts
| Tool Name | Phase | Mode | JSON Input | JSON Output |
|---|---|---|---|---|
| `disk_monitor_status` | 2+ | Read-only | `{}` | `{ enabled: boolean, intervalMinutes: number, lastCheckedAt: string \| null, activeAlerts: DriveAlert[] }` |
| `disk_monitor_config_set` | 2+ | Config write | `{ enabled?: boolean, intervalMinutes?: number, thresholds?: DriveThreshold[] }` | `{ enabled: boolean, intervalMinutes: number, thresholds: DriveThreshold[] }` |
| `disk_monitor_check` | 2+ | Read-only | `{}` | `{ checkedAt: string, drives: DriveInfo[], newAlerts: DriveAlert[] }` |
| `disk_monitor_ack` | 2+ | Alert write | `{ alertId?: string, all?: boolean }` | `{ acknowledgedCount: number, remainingActiveCount: number }` |

---

## 3. State & Data Location

- **Primary Plugin State Dir:** `%USERPROFILE%\.dsh\disk-management\` (overrideable via `DSH_DISK_MANAGEMENT_HOME` for tests/isolation).
- **Persisted Files:**
  - `approval-queue.json` — Pending/executed/dismissed dry-run cleanup plans.
  - `auto-clean-policy.json` — Defaults to **`allowAgentAutoClean: false`**, **`autoCleanOnAlert: false`**, `cooldownMinutes: 60`, `lastAutoCleanAt: null`.
  - `monitor-config.json` — Per-drive threshold rules and alert state.
  - `audit-log.jsonl` — Append-only immutable log of all Recycle Bin executions (`planId`, `source`, `executedAt`, `action: "recycle-bin"`, `bytesReclaimed`, `outcomes`).
- **Legacy Compatibility:** `%USERPROFILE%\.dsh\dsh-disk-cleaner\history.jsonl` continues to be appended for `dsh-disk-cleaner` run history parity.

---

## 4. Safety Gates (Preserved from `disk-management-ai`)

1. **Path Guard (`validateCleanupPath`):**
   - Rejects empty paths, drive roots (`C:\`), UNC/device paths (`\\...`), user home root (`%USERPROFILE%`), `C:\Users`, and OS/system directories (`Windows` except `Windows\Temp\*` and `Windows\SoftwareDistribution\Download\*`, `Program Files`, `Program Files (x86)`, `$Recycle.Bin`, `System Volume Information`, `Boot`, `Recovery`, `EFI`, `PerfLogs`, `MSOCache`, protected `ProgramData\Microsoft\*` subpaths).
   - Rejects **Symlinks and NTFS Junctions** (`lstat` check) to prevent traversal outside allowed roots.
2. **Safe-Only Auto-Clean Boundary (Default OFF):**
   - `allowAgentAutoClean` and `autoCleanOnAlert` **default to `false` (OFF)** and must be explicitly enabled by the user.
   - Even when enabled, `disk_auto_clean_safe` ONLY processes catalog targets with `risk === "safe"`. Any `caution` / `review` cache targets, duplicates, dev artifacts, and large files are skipped and MUST go through `disk_propose_cleanup_plan` -> human Approval Queue (`disk_plan_execute`).
3. **Recycle Bin Only (No Permanent Delete):**
   - All file/folder removals use Windows Recycle Bin via `.NET Microsoft.VisualBasic.FileIO.FileSystem` (`DeleteFile` / `DeleteDirectory` with `RecycleOption.SendToRecycleBin`).
4. **Immutable Audit Log:**
   - Every cleanup execution appends a JSON line to `audit-log.jsonl` before returning.
5. **Fail-Closed Human Approval Gate (`disk_plan_execute` & `disk_auto_clean_policy_set`):**
   - `ApprovalQueueStore.executePlan` and `disk_plan_execute` reject execution unless an explicit approval gate grants permission.
   - `disk_auto_clean_policy_set` requires explicit human approval when transitioning `allowAgentAutoClean` or `autoCleanOnAlert` from `false` to `true` (disabling flags is allowed without approval).
   - In DSH, both gates call `ctx.get('approval').request(...)` and proceed ONLY when the user returns `'allowed-once'`. Missing approval service, missing agent session, `'rejected'`, `'cancelled'`, or `'unavailable'` all fail closed without modifying any file or enabling auto-clean.
6. **Live Dashboard Snapshot & Loopback Binding:**
   - The local HTTP + SSE dashboard binds strictly to loopback (`127.0.0.1:1202`), renders real `DriveInfo { root, total, free, used }`, approval queue plans, monitor alerts, and recent audit entries, and publishes live updates after relevant tool operations.

---

## 5. Live Dashboard Lifecycle & Port-Conflict Behavior (`127.0.0.1:1202`)

1. **Runtime-Enforced Startup (Not Skill-Only):**
   - Every executable cleanup-workflow tool (`disk_overview`, `disk_cache_scan`, `disk_audit`, `disk_tree_scan`, `disk_duplicate_scan`, `disk_dev_artifacts_scan`, `disk_propose_cleanup_plan`, `disk_auto_clean_safe`, `disk_dashboard_start`) invokes the runtime's `ensureDashboardStarted()` hook on first execution in the session. Startup does NOT rely solely on the agent reading `SKILL.md`.
   - The dashboard server is NOT started at DSH boot if disk tools are never called.
   - Bind address is strictly `127.0.0.1`, port `1202` (never `0.0.0.0`).
2. **Same-Process Reuse Only & Foreign-Process Conflict (`EADDRINUSE`):**
   - **Same-process handle:** Only the active HTTP server handle created and held by the current plugin process may be reused (`status: "reused"`, `url: "http://127.0.0.1:1202"`).
   - **Foreign process on port `1202`:** If binding `127.0.0.1:1202` fails with `EADDRINUSE` (another process—including another DSH/Node instance—already owns port `1202`), the plugin MUST treat it as a **conflict**:
     - Do NOT adopt or reuse the foreign process.
     - Do NOT terminate the foreign process and do NOT silently rebind to another port.
     - Return a non-fatal structured status (`status: "port_conflict"`, `port: 1202`, `url: null`, `error: "Port 1202 is already in use by another process"`).
     - The agent workflow continues safely via disk tools while reporting the port conflict.
3. **Teardown:**
   - Registered inside `ctx.effect(...)`; only the plugin instance that owns the listening socket closes it on unload/reload.

---

## 6. Skill Packaging

- Workflow skills live under `skills/<skill-name>/SKILL.md` and are included in `package.json` `"files"` (`"skills"`).
- `lib/skills.js` discovers all 6 bundled skills (`disk-cleanup`, `disk-triage`, `safe-cache-cleanup`, `duplicate-dev-review`, `cleanup-approval-audit`, `disk-monitoring`) and `lib/index.js` (`export const inject = ['tools', 'skills']`) registers them programmatically via `ctx.skills.registerProvider(...)` (`source: 'bundled'`, `BUNDLED_SKILL_RANK = 600`) inside `ctx.effect(...)`, preserving Cordis HMR/unload cleanup.
