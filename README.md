# disk-management-harness-plugin

DeepSeek Harness (DSH) Cordis plugin bundle for safe Windows disk analysis, approval-gated cleanup, and a live local drive dashboard (`127.0.0.1:1202`).

## App Reference

- App repository: [F5-Harness/disk-management-ai](https://github.com/F5-Harness/disk-management-ai)
- Local app folder: `../disk-management-ai` (sibling of this repository)

## Phase 1 Status

Phase 1 provides the minimal DSH bundle scaffold, build/package scripts, architecture contract, and load smoke test:

- `package.json` & `cordis.patch.yml` — DSH bundle manifest and Cordis patch entry
- `lib/index.js` — Minimal Cordis host plugin (`disk_plugin_status` read-only stub)
- `skills/disk-cleanup/SKILL.md` — Packaged workflow skill
- `docs/ARCHITECTURE.md` — Tool JSON contracts, data locations, safety gates, skill packaging, and `127.0.0.1:1202` dashboard lifecycle/port-conflict spec
- `scripts/build.mjs` & `scripts/package.mjs` — Bundle validation and `.tgz` packaging
- `test/smoke.test.mjs` — Load & lifecycle smoke test (no real disk operations)

## Scripts

```powershell
node scripts/build.mjs
node scripts/package.mjs --dry-run
node --test test/smoke.test.mjs
```
