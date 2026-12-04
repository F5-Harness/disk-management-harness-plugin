# disk-management-harness-plugin

DeepSeek Harness (DSH) Cordis plugin bundle for safe Windows disk analysis, human-approved Recycle Bin cleanup, and a live local drive dashboard (`127.0.0.1:1202`).

## App Reference

- App repository: [F5-Harness/disk-management-ai](https://github.com/F5-Harness/disk-management-ai)
- Local app folder: `../disk-management-ai` (sibling of this repository)

## Implemented Components

- `package.json` & `cordis.patch.yml` — DSH bundle manifest (`engines.dsh: >=0.2.2-rc.5 <0.3.0`, `./cordis.patch.yml` export) and Cordis patch (`inject: [tools, skills]`, default `127.0.0.1:1202`).
- `lib/index.js` — Cordis plugin entry point wiring `createDiskEngine`, `registerDiskTools`, `registerBundledSkills`, `createDashboard`, live snapshot/event publishing, and full HMR/unload teardown inside `ctx.effect(...)`.
- `lib/tools/` — Registers `disk_plugin_status` plus all 21 disk engine tools (22 total) with DSH `ToolDefinition` `output: { schema, render }` contracts and a fail-closed `ctx.approval` human approval gate on `disk_plan_execute`.
- `lib/skills.js` & `skills/` — Programmatically registers 6 bundled workflow skills (`disk-cleanup`, `disk-triage`, `safe-cache-cleanup`, `duplicate-dev-review`, `cleanup-approval-audit`, `disk-monitoring`) via `ctx.skills.registerProvider`.
- `lib/engine/` — Standalone Windows disk engine: Path Guard (`validateCleanupPath`), symlink/junction & TOCTOU file-identity revalidation, Windows Recycle Bin deletion (`Microsoft.VisualBasic.FileIO.FileSystem`), Approval Queue, Safe-Only Auto-Cleaner (default OFF), Monitor Scheduler, and immutable `audit-log.jsonl`.
- `lib/dashboard.js` & `lib/dashboard.html` — Lazy-start loopback-only (`127.0.0.1:1202`) HTTP + SSE dashboard displaying live `DriveInfo { root, total, free, used }`, approval queue plans, monitor alerts, recent audit log entries, and scan/cleanup events. Same-process handle reuse only; foreign `EADDRINUSE` is reported non-fatally as `port_conflict`.
- `docs/ARCHITECTURE.md` & `docs/DSH-COMPAT.md` — Runtime contract, safety gates, and DSH `0.2.2-rc.5` compatibility report.
- `scripts/build.mjs` & `scripts/package.mjs` — Bundle validation (`dist/bundle-manifest.json`) and `.tgz` packaging.

## Prerequisites & Install

- **OS:** Windows (uses PowerShell + `.NET Microsoft.VisualBasic.FileIO.FileSystem` for Recycle Bin moves)
- **Node.js:** `>=22`
- **DeepSeek Harness:** `@deepseek-ai/dsh >=0.2.2-rc.5 <0.3.0`

Install into a DSH profile from a local checkout:

```powershell
dsh plugin --profile headless add F:\CodeEverything\disk-management-harness-plugin
# or target another profile such as web / desktop
```

## Usage, Approval & State

- **Live Dashboard:** Invoking `disk_overview` (or any cleanup-workflow tool) lazily starts the loopback dashboard at `http://127.0.0.1:1202` (open in a browser to view drives, plans, alerts, audit log, and live SSE events).
- **Human Approval:** `disk_plan_execute` and enabling `allowAgentAutoClean` / `autoCleanOnAlert` via `disk_auto_clean_policy_set` require explicit `'allowed-once'` approval from DSH `ctx.approval` (fail-closed if unavailable or rejected).
- **State Directory:** `%USERPROFILE%\.dsh\disk-management\` (overrideable via `DSH_DISK_MANAGEMENT_HOME`).

## Scripts

```powershell
npm run build
npm test
npm run package -- --dry-run
```

## Tools

| Tool | Effect | Approval-gated |
| --- | --- | --- |
| `disk_plugin_status` | Read-only plugin/runtime status | No |
| `disk_dashboard_start` | Starts or reuses the local dashboard server (default `127.0.0.1:1202`) | No |
| `disk_overview` | Read-only drive overview | No |
| `disk_cache_catalog` | Read-only list of cache catalog targets | No |
| `disk_cache_scan` | Read-only measurement of reclaimable cache bytes | No |
| `disk_audit` | Read-only disk space audit | No |
| `disk_tree_scan` | Read-only directory tree scan | No |
| `disk_duplicate_scan` | Read-only duplicate file scan | No |
| `disk_dev_artifacts_scan` | Read-only developer artifact scan | No |
| `disk_propose_cleanup_plan` | Creates a pending dry-run plan in the Approval Queue (deletes nothing) | No |
| `disk_plan_list` | Read-only list of plans | No |
| `disk_plan_get` | Read-only plan details | No |
| `disk_plan_dismiss` | Dismisses a pending plan (no file changes) | No |
| `disk_plan_execute` | Moves approved plan items to the Recycle Bin and writes an audit entry | Yes (`ctx.approval`) |
| `disk_audit_log_list` | Read-only audit log entries | No |
| `disk_auto_clean_safe` | Moves `safe`-risk cache targets to the Recycle Bin; requires `allowAgentAutoClean` to be enabled | No per call (policy default OFF; enabling the policy is gated) |
| `disk_auto_clean_policy_get` | Read-only auto-clean policy | No |
| `disk_auto_clean_policy_set` | Updates auto-clean policy | Yes when enabling `allowAgentAutoClean` / `autoCleanOnAlert` |
| `disk_monitor_status` | Read-only monitor schedule and active alerts | No |
| `disk_monitor_config_set` | Updates monitor enablement, interval and per-drive thresholds | No |
| `disk_monitor_check` | Immediate threshold check; records new alerts in monitor state and, if `autoCleanOnAlert` is enabled, triggers a safe-only cache cleanup to the Recycle Bin | No per call (enabling `autoCleanOnAlert` is approval-gated) |
| `disk_monitor_ack` | Acknowledges one or all active alerts | No |

## Configuration

Plugin config keys (defaults from `DEFAULT_CONFIG` in `lib/index.js`):

| Key | Default | Meaning |
| --- | --- | --- |
| `dashboardHost` | `'127.0.0.1'` | Host the dashboard binds to |
| `dashboardPort` | `1202` | Dashboard port |

The state directory defaults to `%USERPROFILE%\.dsh\disk-management\` and can be overridden with the `DSH_DISK_MANAGEMENT_HOME` environment variable.
