---
name: safe-cache-cleanup
description: Discover Windows cache targets and run policy-gated safe-only cache cleanup with live dashboard updates. Use when the user asks to clear Windows caches or temp files with safe-only automatic cleanup.
---

# Safe Cache Cleanup Workflow

1. **Start Live Dashboard**: Call `disk_dashboard_start` so scan and cleanup events stream to `http://127.0.0.1:1202` (handle `port_conflict` non-fatally).
2. **Catalog & Scan**: Run `disk_cache_catalog` to inspect known targets, then `disk_cache_scan` (`{ drive, ids }`) for real reclaimable byte counts.
3. **Policy Gate (`allowAgentAutoClean` Default OFF)**: Check `disk_auto_clean_policy_get`. Only run `disk_auto_clean_safe` if `allowAgentAutoClean === true` (explicitly enabled via `disk_auto_clean_policy_set`).
4. **Safe-Only Boundary**: `disk_auto_clean_safe` cleans only `risk === "safe"` targets via Recycle Bin. Submit any `caution` / `review` targets to `disk_propose_cleanup_plan` for human approval.
