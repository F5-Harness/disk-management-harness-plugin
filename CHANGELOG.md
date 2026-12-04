# Changelog

All notable changes to this project are documented here, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Argument validation on the raw tool registration path (used when `@deepseek-ai/dsh-tools` is unavailable): required fields, types, enums, nested items and unknown properties are rejected with `invalid arguments: ...`.
- README tool table and configuration section.
- `when to use` guidance in every bundled skill description.

### Changed
- Tool descriptions say whether each tool is read-only or what it changes, and when to use it rather than a sibling. `disk_monitor_check` now states that it can trigger safe auto-clean when `autoCleanOnAlert` is enabled.
- Scan results are trimmed to keep the rendered output under 16 KiB: `disk_tree_scan` (up to 25 children, 15 largest files), `disk_duplicate_scan` (up to 20 groups, 10 files per group), `disk_dev_artifacts_scan` (up to 40 artifacts), reduced further when long paths would exceed the budget. Omitted counts and a `hint` are returned.
- `disk_duplicate_scan` `groupCount` counts every duplicate set found, including sets beyond the scanner's 120-group list.

### Fixed
- Tree, duplicate and dev-artifact scans stop when the tool call is aborted.

## 2026-12-03

### Fixed
- `disk_plan_get` returns lossless JSON output (044cbb8).
- `disk_dashboard_start` output schema accepts `url: null` via `oneOf` (044cbb8).
- Monitor thresholds are upserted per drive, with `C:` / `C:\` normalisation (044cbb8).
