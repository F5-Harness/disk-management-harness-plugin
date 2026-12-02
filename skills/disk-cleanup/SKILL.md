---
name: disk-cleanup
description: Safe Windows disk analysis and approval-gated cleanup workflow using disk-management-harness-plugin.
---

# Disk Cleanup Workflow (Phase 1 Contract)

1. **Start Live Dashboard**: When beginning a disk-cleanup workflow, ensure the local live dashboard is active at `http://127.0.0.1:1202` (lazy-started on workflow entry; reuses existing healthy instance; reports `port_conflict` non-fatally if occupied by another process).
2. **Read-Only Discovery First**: Use `disk_overview`, `disk_cache_scan`, `disk_audit`, `disk_tree_scan`, `disk_duplicate_scan`, and `disk_dev_artifacts_scan` to gather real byte counts before proposing any cleanup.
3. **Safety Gates**:
   - Never target protected OS paths, drive roots, user home roots, UNC paths, or symlinks/junctions.
   - `disk_auto_clean_safe` may only clean `risk === "safe"` Windows cache targets when `allowAgentAutoClean` is enabled.
   - All `review` / `caution` items, duplicates, dev artifacts, and large files must be submitted via `disk_propose_cleanup_plan` for human approval.
   - All deletions must move items to the Windows Recycle Bin and record an immutable entry in `audit-log.jsonl`.
