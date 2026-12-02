# DSH 0.2.2-rc.5 Compatibility Report

Verified against `@deepseek-ai/dsh@0.2.2-rc.5`, `@deepseek-ai/dsh-tools@0.2.2-rc.5`, `@deepseek-ai/dsh-skill@0.2.2-rc.5`, `@deepseek-ai/dsh-experimental-badge-skill-bundle@0.2.2-rc.5`, and `@deepseek-ai/dsh-skill-badge@0.2.2-rc.5` installed in an isolated temporary directory (`%TEMP%\dsh-compat-test`).

## 1. Bundle Manifest & Cordis Patch

- **Bundle manifest (`package.json`)**: Official DSH bundles (e.g. `@deepseek-ai/dsh-experimental-badge-skill-bundle/package.json:39-43`) declare:
  ```json
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  }
  ```
  and export `"./cordis.patch.yml": "./cordis.patch.yml"` in `exports` (`package.json:22`).
- **Cordis patch (`cordis.patch.yml`)**: Uses a YAML list of patch operations (`- insert: [{ id, name, inject, config }]`). Our `cordis.patch.yml:3-9` matches this structure and was parsed by `dsh --profile headless --dump-config`.

## 2. `ctx.tools.register` / `ToolDefinition` Contract

- In `@deepseek-ai/dsh-tools/lib/types/index.d.ts:50`, `ToolsService.register(definition: ToolDefinition, options?: ToolRegistrationOptions): () => void` returns a disposer function.
- In `@deepseek-ai/dsh-tools/lib/types/contracts.d.ts:23-36`, `ToolDefinition` extends `ToolSchema` and **requires**:
  - `readonly output: ToolOutputDefinition` (`schema: JsonSchemaNode` + `render(args, value): ContentBlock[]`)
  - `execute(args: unknown, exec: ToolRunContext): Promise<unknown>` returning the canonical JSON value declared by `output.schema`.

## 3. Skill Registration & Packaging

- Bundled skills in DSH 0.2.2-rc.5 are registered programmatically via `ctx.skills.registerProvider(() => provider)` (see `@deepseek-ai/dsh-skill-badge/lib/index.js:47-50`, with `inject = ["skills"]`) or `ctx.skills.register(...)` (`@deepseek-ai/dsh-skill/lib/types/index.d.ts:79`).
- Filesystem `SKILL.md` files inside a plugin package's `skills/` directory are not auto-discovered by DSH unless a provider reads and registers them.

## 4. Lifecycle

- Cordis 4 plugins export `name`, `inject`, and `apply(ctx, config)`.
- `ctx.effect(() => { const dispose = ctx.tools.register(...); return () => { if (typeof dispose === 'function') dispose(); }; })` in `lib/index.js:33-66` aligns with Cordis 4 effect/disposer lifecycle.

## 5. Isolated `DSH_HOME` Smoke Test

Executed in an isolated temporary `DSH_HOME` (`%TEMP%\dsh-home-test`) with no real disk operations:

1. **Install plugin into isolated profile**:
   - Command: `dsh plugin --profile headless add F:\CodeEverything\disk-management-harness-compat`
   - Result: Exit code `0` (`+ disk-management-harness-plugin link:F:/CodeEverything/disk-management-harness-compat`).
2. **Dump composed profile config**:
   - Command: `dsh --profile headless --dump-config`
   - Result: Exit code `0`. Output included:
     ```yaml
     # == disk-management-harness-plugin
     - id: disk-management-harness-plugin
       name: disk-management-harness-plugin
       inject:
         - tools
       config:
         dashboardHost: 127.0.0.1
         dashboardPort: 1202
     ```
3. **Boot headless CLI help**:
   - Command: `dsh --profile headless --help`
   - Result: Exit code `0`.

## 6. Scaffold Mistakes Identified (Evidence Only — Not Modified)

1. **Missing mandatory `output` on `ToolDefinition`**:
   - Evidence: `lib/index.js:34-61` calls `ctx.tools.register({ name: 'disk_plugin_status', description, parameters, execute })` without `output: { schema, render }`, which is mandatory in `@deepseek-ai/dsh-tools/lib/types/contracts.d.ts:23-25`.
2. **Missing `./cordis.patch.yml` in `package.json` `exports`**:
   - Evidence: `package.json:8-11` only exports `"."` and `"./package.json"`, omitting `"./cordis.patch.yml": "./cordis.patch.yml"` (present in `@deepseek-ai/dsh-experimental-badge-skill-bundle/package.json:22`).
3. **Unregistered `skills/disk-cleanup/SKILL.md`**:
   - Evidence: `package.json:14` includes `"skills"` in `files` and `skills/disk-cleanup/SKILL.md:1-14` exists, but `lib/index.js:10` only injects `['tools']` and `cordis.patch.yml:6` only injects `[tools]` without injecting `skills` or calling `ctx.skills.register` / `ctx.skills.registerProvider`.
