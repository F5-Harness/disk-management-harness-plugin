---
name: duplicate-dev-review
description: Scan for duplicate files and development build artifacts and stage them for human-approved cleanup. Use when the user asks to find duplicate files or rebuildable developer artifacts such as node_modules.
---

# Duplicate & Dev-Artifact Review Workflow

1. **Start Live Dashboard**: Call `disk_dashboard_start` to surface scan progress on `http://127.0.0.1:1202` (treat `port_conflict` as non-fatal).
2. **Scan Read-Only**:
   - Use `disk_duplicate_scan` (`{ path, minSizeMb }`) to group identical files and measure `totalWastedBytes`.
   - Use `disk_dev_artifacts_scan` (`{ path, maxDepth }`) to locate `node_modules`, `target`, `dist`, `.venv`, or build caches.
3. **Human Review Required**: Never auto-clean duplicates or dev artifacts. Present grouped findings with paths and byte counts, then submit approved selections to `disk_propose_cleanup_plan`.
