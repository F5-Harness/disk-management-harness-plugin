---
name: disk-cleanup
description: Safe Windows disk analysis and approval-gated cleanup workflow using disk-management-harness-plugin. Use when the user asks to free up disk space or clean up a Windows drive safely.
---

# Disk Cleanup Workflow

1. **Runtime-Started Live Dashboard (`127.0.0.1:1202`)**: The plugin runtime automatically starts the local dashboard on `http://127.0.0.1:1202` when the first executable cleanup-workflow tool runs (or via `disk_dashboard_start`). Only the same-process server handle is reused; any foreign process on port `1202` is reported as a non-fatal `port_conflict`.
2. **Read-Only Discovery First**: Use `disk_overview`, `disk_cache_catalog`, `disk_cache_scan`, `disk_audit`, `disk_tree_scan`, `disk_duplicate_scan`, and `disk_dev_artifacts_scan` to gather real byte counts before proposing any cleanup.
3. **Safety Gates & Default-OFF Auto-Clean**:
   - Never target protected OS paths, drive roots, user home roots, UNC paths, or symlinks/junctions.
   - `allowAgentAutoClean` and `autoCleanOnAlert` default to `false` (OFF). Enabling either flag via `disk_auto_clean_policy_set` requires explicit human approval (`ctx.approval`); `disk_auto_clean_safe` may only clean `risk === "safe"` Windows cache targets after approval.
   - All `review` / `caution` items, duplicates, dev artifacts, and large files must be submitted via `disk_propose_cleanup_plan` for human approval (`disk_plan_list`, `disk_plan_get`, `disk_plan_execute`, `disk_plan_dismiss`).
   - All deletions must move items to the Windows Recycle Bin and record an immutable entry in `audit-log.jsonl` (`disk_audit_log_list`).
