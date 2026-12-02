# Architecture Contract — `disk-management-harness-plugin`

> **Phase 1 Status:** This document defines the runtime contract for the DeepSeek Harness (DSH) Cordis plugin bundle, referencing [`../disk-management-ai`](../disk-management-ai) as the behavioral source of truth. In Phase 1, only the bundle scaffold (`disk_plugin_status`), build/package scripts, and load smoke test are implemented.

---

## 1. DSH Bundle & Cordis Structure

- **Package (`package.json`):** ESM (`"type": "module"`), Node `>=22`, declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" }, "compatibility": { "profiles": ["web", "desktop", "sdk"], "platforms": ["win32"] } }`.
- **Bundle Patch (`cordis.patch.yml`):** Inserts host plugin `disk-management-harness-plugin` with `inject: [tools]` (and `skills` in Phase 2+) and default dashboard config (`127.0.0.1:1202`).
- **Lifecycle:** All tools, skill registrations, and local HTTP server handles MUST be registered inside `ctx.effect(...)` so Cordis HMR/unload tears them down cleanly.

---

## 2. Tool Surface & JSON Contracts

All tools return structured JSON objects (and concise text/JSON content blocks for DSH `ctx.tools`).

| Tool Name | Phase | Mode | JSON Input | JSON Output (Summary) |
|---|---|---|---|---|
| `disk_plugin_status` | 1 | Read-only | `{}` | `{ plugin, phase, ready, dashboard: { host, port, url, lifecycle }, safety }` |
| `disk_dashboard_start` | 2+ | Local UI | `{ reason?: string }` | `{ status: "started" \| "reused" \| "port_conflict", host: "127.0.0.1", port: 1202, url: string \| null, error?: string }` |
| `disk_overview` | 2+ | Read-only | `{}` | `{ drives: DriveInfo[], cacheTargetCount: number, dashboardUrl?: string }` |
| `disk_cache_scan` | 2+ | Read-only | `{ drive?: string, ids?: string[] }` | `{ totalReclaimableBytes: number, targets: CacheScanItem[] }` |
| `disk_audit` | 2+ | Read-only | `{ force?: boolean }` | `{ areas: AuditArea[], largestApps: AppArea[], planSteps: AuditStep[] }` |
| `disk_tree_scan` | 2+ | Read-only | `{ path: string, maxEntries?: number }` | `{ root: string, totalBytes: number, totalFiles: number, children: TreeNode[], largestFiles: FileEntry[] }` |
| `disk_duplicate_scan` | 2+ | Read-only | `{ path: string, minSizeMb?: number }` | `{ root: string, groupCount: number, totalWastedBytes: number, duplicateGroups: DuplicateGroup[] }` |
| `disk_dev_artifacts_scan` | 2+ | Read-only | `{ path: string, maxDepth?: number }` | `{ root: string, totalBytes: number, artifacts: DevArtifact[] }` |
| `disk_auto_clean_safe` | 2+ | Safe-only write | `{ drive?: string, targetIds?: string[] }` | `{ executed: boolean, reason?: string, targetsCleaned: string[], skippedNonSafe: string[], itemsMoved: number, bytesReclaimed: number, auditEntryId?: string }` |
| `disk_propose_cleanup_plan` | 2+ | Dry-run queue | `{ title: string, summary: string, items: PlanItemInput[] }` | `{ planId: string, title: string, itemCount: number, totalEstimatedBytes: number, blockedCount: number, status: "pending" }` |
| `disk_monitor_status` | 2+ | Read-only | `{}` | `{ enabled: boolean, intervalMinutes: number, lastCheckedAt: string \| null, activeAlerts: DriveAlert[] }` |

---

## 3. State & Data Location

- **Primary Plugin State Dir:** `%USERPROFILE%\.dsh\disk-management\` (overrideable via `DSH_DISK_MANAGEMENT_HOME` for tests/isolation).
- **Persisted Files:**
  - `approval-queue.json` — Pending/executed/dismissed dry-run cleanup plans.
  - `auto-clean-policy.json` — `allowAgentAutoClean`, `autoCleanOnAlert`, `cooldownMinutes`, `lastAutoCleanAt`.
  - `monitor-config.json` — Per-drive threshold rules and alert state.
  - `audit-log.jsonl` — Append-only immutable log of all Recycle Bin executions (`planId`, `source`, `executedAt`, `action: "recycle-bin"`, `bytesReclaimed`, `outcomes`).
- **Legacy Compatibility:** `%USERPROFILE%\.dsh\dsh-disk-cleaner\history.jsonl` continues to be appended for `dsh-disk-cleaner` run history parity.

---

## 4. Safety Gates (Preserved from `disk-management-ai`)

1. **Path Guard (`validateCleanupPath`):**
   - Rejects empty paths, drive roots (`C:\`), UNC/device paths (`\\...`), user home root (`%USERPROFILE%`), `C:\Users`, and OS/system directories (`Windows` except `Windows\Temp\*` and `Windows\SoftwareDistribution\Download\*`, `Program Files`, `Program Files (x86)`, `$Recycle.Bin`, `System Volume Information`, `Boot`, `Recovery`, `EFI`, `PerfLogs`, `MSOCache`, protected `ProgramData\Microsoft\*` subpaths).
   - Rejects **Symlinks and NTFS Junctions** (`lstat` check) to prevent traversal outside allowed roots.
2. **Safe-Only Auto-Clean Boundary:**
   - `disk_auto_clean_safe` ONLY processes catalog targets with `risk === "safe"` AND requires `policy.allowAgentAutoClean === true`.
   - Any `caution` / `review` cache targets, duplicates, dev artifacts, and large files are skipped by auto-clean and MUST go through `disk_propose_cleanup_plan` -> human Approval Queue.
3. **Recycle Bin Only (No Permanent Delete):**
   - All file/folder removals use Windows Recycle Bin via `.NET Microsoft.VisualBasic.FileIO.FileSystem` (`DeleteFile` / `DeleteDirectory` with `RecycleOption.SendToRecycleBin`).
4. **Immutable Audit Log:**
   - Every cleanup execution appends a JSON line to `audit-log.jsonl` before returning.
5. **Loopback & Session Auth:**
   - Local HTTP endpoints bind strictly to `127.0.0.1` and validate a per-process session token (`X-DiskPilot-Token`) on state-changing routes.

---

## 5. Live Dashboard Lifecycle & Port-Conflict Behavior (`127.0.0.1:1202`)

When an agent begins a disk-cleanup workflow (triggered lazily on the first disk workflow/tool invocation in a session, or via `disk_dashboard_start`):

1. **Lazy Startup & Idempotency:**
   - The dashboard server is NOT started at DSH boot if disk tools are never used.
   - Once started by this plugin instance, subsequent workflow/tool calls reuse the active server handle and push updated drive/scan state.
   - Bind address is strictly `127.0.0.1`, port `1202` (never `0.0.0.0`).
2. **Port-Conflict Handling (`EADDRINUSE` on `127.0.0.1:1202`):**
   - On `EADDRINUSE`, probe `GET http://127.0.0.1:1202/api/health` with a `500ms` timeout.
   - **Case A — Healthy & owned by this plugin** (`200 OK` with `{ service: "disk-management-harness-plugin" }`):
     - Reuse the running dashboard (`status: "reused"`, `url: "http://127.0.0.1:1202"`). Do NOT kill it or fail the workflow.
   - **Case B — Occupied by a foreign process** (timeout, connection error, or mismatched service identity):
     - Do NOT terminate the foreign process and do NOT silently bind a random port.
     - Return a non-fatal structured status (`status: "port_conflict"`, `port: 1202`, `url: null`, `error: "Port 1202 is already in use by another process"`).
     - The agent continues the disk workflow normally via tools and informs the user that the live dashboard at `127.0.0.1:1202` could not start due to a port conflict.
3. **Teardown:**
   - Registered inside `ctx.effect(...)`; only the plugin instance that owns the listening socket closes it on unload/reload.

---

## 6. Skill Packaging

- Workflow skills live under `skills/<skill-name>/SKILL.md` (with optional `references/` subdirectories) and are included in `package.json` `"files"` (`"skills"`).
- Phase 1 ships `skills/disk-cleanup/SKILL.md`, which instructs the agent to trigger the `127.0.0.1:1202` dashboard on workflow start, run read-only scans before proposing plans, and respect all Path Guard, Approval Queue, and Recycle Bin rules.
- In Phase 2+, `lib/index.js` will inject `skills` (`export const inject = ['tools', 'skills']`) and register `skills/` onto `ctx.skills` inside `ctx.effect(...)`, matching DSH bundle conventions.
