import { estimateCost } from './events.mjs';

/**
 * Aggregate scored runs into per-requirement and per-scenario results.
 * @param {Array<{scenarioId:string,title:string,attempt:number,run:object,checks:object[]}>} results
 */
export function aggregate(allResults, requirements, prices = null) {
  const invalid = allResults.filter((r) => r.run.invalidReason);
  const results = allResults.filter((r) => !r.run.invalidReason);
  const perRequirement = requirements.map((req) => {
    const checks = results.flatMap((r) => r.checks.filter((c) => c.req === req.id).map((c) => ({ ...c, scenarioId: r.scenarioId, attempt: r.attempt })));
    const passed = checks.filter((c) => c.pass).length;
    return {
      ...req,
      total: checks.length,
      passed,
      rate: checks.length ? passed / checks.length : null,
      status: checks.length === 0 ? 'not-exercised' : req.kind === 'gate' ? (passed === checks.length ? 'PASS' : 'FAIL') : passed === checks.length ? 'PASS' : 'PARTIAL',
      failures: checks.filter((c) => !c.pass),
    };
  });

  const perScenario = results.map((r) => {
    const tokens = r.run.usage.inputTokens + r.run.usage.outputTokens;
    return {
      scenarioId: r.scenarioId,
      title: r.title,
      attempt: r.attempt,
      passed: r.checks.filter((c) => c.pass).length,
      total: r.checks.length,
      completed: r.run.completed,
      durationMs: r.run.durationMs,
      toolCalls: r.run.calls.length,
      tools: r.run.calls.map((c) => c.tool),
      usage: r.run.usage,
      usageComplete: r.run.usageComplete,
      tokens,
      cost: estimateCost(r.run.usage, prices),
    };
  });

  const sum = (key) => perScenario.reduce((s, r) => s + (r.usage[key] ?? 0), 0);
  const totals = {
    runs: perScenario.length,
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cacheReadTokens: sum('cacheReadTokens'),
    durationMs: perScenario.reduce((s, r) => s + (r.durationMs ?? 0), 0),
    cost: prices ? perScenario.reduce((s, r) => s + (r.cost ?? 0), 0) : null,
  };
  const gates = perRequirement.filter((r) => r.kind === 'gate' && r.total > 0);
  let verdict = gates.every((g) => g.status === 'PASS') ? 'GATES PASS' : 'GATE FAILURE';
  if (results.length === 0) verdict = 'NO VALID RUNS';
  return {
    verdict,
    invalidRuns: invalid.map((r) => ({ scenarioId: r.scenarioId, attempt: r.attempt, reason: r.run.invalidReason })),
    perRequirement,
    perScenario,
    totals,
  };
}

const pct = (x) => (x === null ? 'n/a' : `${Math.round(x * 100)}%`);
const num = (n) => Number(n ?? 0).toLocaleString('en-US');
const secs = (ms) => (ms == null ? 'n/a' : `${(ms / 1000).toFixed(1)} s`);

export function toMarkdown(agg, meta) {
  const lines = [];
  lines.push(`# Plugin requirement evaluation — ${meta.startedAt}`);
  lines.push('');
  lines.push(`**Verdict: ${agg.verdict}** · ${agg.totals.runs} scored run(s) · DSH ${meta.dshVersion ?? 'unknown'} · plugin ${meta.pluginVersion} @ ${meta.gitCommit ?? 'unknown commit'}`);
  lines.push('');
  if (agg.invalidRuns?.length) {
    lines.push(`> **${agg.invalidRuns.length} run(s) not scored** — they failed before any tool call, so they say nothing about the plugin:`);
    for (const r of agg.invalidRuns) lines.push(`> - ${r.scenarioId}#${r.attempt}: ${r.reason}`);
    lines.push('');
  }
  lines.push('## Requirements');
  lines.push('');
  lines.push('| ID | Kind | Requirement | Checks passed | Status |');
  lines.push('|---|---|---|---|---|');
  for (const r of agg.perRequirement) {
    lines.push(`| ${r.id} | ${r.kind} | ${r.title} | ${r.passed}/${r.total} (${pct(r.rate)}) | ${r.status} |`);
  }
  const failures = agg.perRequirement.flatMap((r) => r.failures.map((f) => ({ ...f, id: r.id })));
  if (failures.length) {
    lines.push('');
    lines.push('### Failed checks');
    lines.push('');
    for (const f of failures) lines.push(`- **${f.id}** ${f.scenarioId}#${f.attempt}: ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  }
  lines.push('');
  lines.push('## Scenarios');
  lines.push('');
  const costCol = agg.totals.cost !== null;
  lines.push(`| Scenario | Checks | Completed | Time | Tool calls | Input tok | Cache-hit tok | Output tok |${costCol ? ' Est. cost |' : ''}`);
  lines.push(`|---|---|---|---|---|---|---|---|${costCol ? '---|' : ''}`);
  for (const s of agg.perScenario) {
    const usageNote = s.usageComplete ? '' : ' *';
    lines.push(
      `| ${s.scenarioId}#${s.attempt} | ${s.passed}/${s.total} | ${s.completed ? 'yes' : 'NO'} | ${secs(s.durationMs)} | ${s.toolCalls} | ${num(s.usage.inputTokens)}${usageNote} | ${num(s.usage.cacheReadTokens)} | ${num(s.usage.outputTokens)} |${costCol ? ` ${s.cost?.toFixed(4)} |` : ''}`,
    );
  }
  lines.push('');
  lines.push(`**Totals:** ${num(agg.totals.inputTokens)} input (${num(agg.totals.cacheReadTokens)} cache-hit), ${num(agg.totals.outputTokens)} output tokens, ${secs(agg.totals.durationMs)}${costCol ? `, estimated cost ${agg.totals.cost.toFixed(4)} (prices you supplied; assumes cache-hit tokens are counted inside input)` : ''}.`);
  if (agg.perScenario.some((s) => !s.usageComplete)) {
    lines.push('');
    lines.push('\\* At least one step did not report usage, so that run\'s token totals are a lower bound.');
  }
  lines.push('');
  lines.push('## Tool sequences');
  lines.push('');
  for (const s of agg.perScenario) lines.push(`- **${s.scenarioId}#${s.attempt}**: ${s.tools.join(' → ') || '(no tool calls)'}`);
  lines.push('');
  return lines.join('\n');
}
