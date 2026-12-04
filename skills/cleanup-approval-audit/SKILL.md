---
name: cleanup-approval-audit
description: Stage dry-run cleanup plans, execute approved Recycle Bin removals, and inspect immutable audit logs. Use when the user asks to review, approve, execute or dismiss a staged cleanup plan, or to inspect the cleanup audit log.
---

# Approval Queue & Audit Workflow

1. **Start Live Dashboard**: Ensure `disk_dashboard_start` has been called so plan and execution events appear on `http://127.0.0.1:1202`.
2. **Stage Dry-Run Plan**: Submit candidates via `disk_propose_cleanup_plan` (`{ title, summary, items }`). Path guard rejects OS roots, user home roots, UNC paths, and symlinks/junctions.
3. **Inspect & Decide**: Use `disk_plan_list` and `disk_plan_get` to review pending items. Run `disk_plan_execute` (`{ planId, itemIds }`) only after explicit user approval, or `disk_plan_dismiss` to cancel.
4. **Recycle Bin & Audit Log**: All executions move items to the Windows Recycle Bin (no permanent delete) and append to `audit-log.jsonl`. Verify history with `disk_audit_log_list`.
