---
name: disk-triage
description: Read-only Windows disk triage, drive capacity overview, and directory tree inspection with live dashboard startup. Use when the user asks what is using disk space, which drives are full, or to inspect a directory tree.
---

# Disk Triage Workflow

1. **Start Live Dashboard**: Call `disk_dashboard_start` (or run any discovery tool) to ensure the local dashboard is active on `http://127.0.0.1:1202`. If `status === "port_conflict"`, continue via tools and report the conflict without killing the foreign process.
2. **Drive Overview & Audit**: Run `disk_overview` for real drive capacity/free bytes, then `disk_audit` to identify top space-consuming areas and apps.
3. **Drill Down**: Use `disk_tree_scan` (`{ path, maxEntries }`) on high-usage folders to inspect directory sizes and largest files.
4. **Read-Only Guarantee**: Never delete or modify files during triage; route any candidate items into `disk_propose_cleanup_plan`.
