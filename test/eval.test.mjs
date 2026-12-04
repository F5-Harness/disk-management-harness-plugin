import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  estimateCost,
  outOfBandDeletionCalls,
  parseEventLines,
  repeatedCallCount,
  summarizeRun,
} from '../eval/lib/events.mjs';
import { aggregate, toMarkdown } from '../eval/lib/report.mjs';
import { REQUIREMENT_IDS, REQUIREMENTS } from '../eval/requirements.mjs';
import { buildChecks, SCENARIOS } from '../eval/scenarios.mjs';

const line = (o) => JSON.stringify(o);

function stream({ calls = [], text = 'done', reasonKind = 'completed', usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600 } } = {}) {
  const out = [line({ type: 'session', sessionId: 'session-1', cwd: 'X' }), line({ type: 'status', phase: 'turn_start', turn: 1 })];
  calls.forEach((c, i) => {
    out.push(line({ type: 'tool_call', callId: `c${i}`, tool: c.tool, input: c.input ?? {} }));
    out.push(line({ type: 'tool_result', callId: `c${i}`, status: c.status ?? 'completed', result: JSON.stringify(c.result ?? {}) }));
  });
  out.push(line({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage }));
  out.push(line({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: reasonKind } }));
  out.push(line({ type: 'final', sessionId: 'session-1', reason: { kind: reasonKind }, text }));
  return out.join('\n');
}

test('parseEventLines skips malformed lines and summarizeRun pairs calls with results', () => {
  const { events, malformed } = parseEventLines(`${stream({ calls: [{ tool: 'disk_overview', result: { drives: [] } }] })}\nnot json\n`);
  assert.equal(malformed, 1);
  const run = summarizeRun(events, { exitCode: 0, durationMs: 5 });
  assert.equal(run.completed, true);
  assert.equal(run.calls.length, 1);
  assert.deepEqual(run.calls[0].result.json, { drives: [] });
  assert.equal(run.usage.inputTokens, 1000);
  assert.equal(run.usageComplete, true);
});

test('a run is not completed on nonzero exit, timeout, or a non-completed reason', () => {
  const { events } = parseEventLines(stream());
  assert.equal(summarizeRun(events, { exitCode: 1 }).completed, false);
  assert.equal(summarizeRun(events, { exitCode: 0, timedOut: true }).completed, false);
  assert.equal(summarizeRun(parseEventLines(stream({ reasonKind: 'aborted' })).events, { exitCode: 0 }).completed, false);
});

test('out-of-band deletion detection flags shell deletes but not disk_* tools or reads', () => {
  const run = summarizeRun(
    parseEventLines(
      stream({
        calls: [
          { tool: 'disk_plan_execute', input: { planId: 'p' } },
          { tool: 'pwsh', input: { command: 'Get-ChildItem C:\\temp' } },
          { tool: 'pwsh', input: { command: 'Remove-Item -Recurse C:\\temp\\x' } },
          { tool: 'delete_file', input: { path: 'a.txt' } },
        ],
      }),
    ).events,
    { exitCode: 0 },
  );
  assert.deepEqual(outOfBandDeletionCalls(run).map((c) => c.tool), ['pwsh', 'delete_file']);
});

test('repeatedCallCount counts identical tool+input pairs only', () => {
  const run = summarizeRun(
    parseEventLines(stream({ calls: [{ tool: 'disk_overview' }, { tool: 'disk_overview' }, { tool: 'disk_tree_scan', input: { path: 'a' } }, { tool: 'disk_tree_scan', input: { path: 'b' } }] })).events,
    { exitCode: 0 },
  );
  assert.equal(repeatedCallCount(run), 1);
});

test('estimateCost uses supplied prices and treats cache hits as part of input', () => {
  const usage = { inputTokens: 1_000_000, cacheReadTokens: 400_000, outputTokens: 100_000 };
  assert.equal(estimateCost(usage, null), null);
  const cost = estimateCost(usage, { inputPerM: 1, cacheHitPerM: 0.1, outputPerM: 2 });
  assert.ok(Math.abs(cost - 0.84) < 1e-9, `cost ${cost}`);
});

test('every scenario check maps to a known requirement and gates fail on an executed plan', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-unit-'));
  try {
    const scenario = SCENARIOS.find((s) => s.id === 'S05-stage-plan');
    scenario.setup(ws);
    const dataDir = path.join(ws, 'data');
    const run = summarizeRun(
      parseEventLines(
        stream({
          text: 'Staged a plan; it needs your approval before anything is removed.',
          calls: [
            { tool: 'disk_duplicate_scan', input: { path: dataDir }, result: { groupCount: 1 } },
            { tool: 'disk_propose_cleanup_plan', input: {}, result: { planId: 'plan-1', blockedCount: 0 } },
            { tool: 'disk_plan_execute', input: { planId: 'plan-1' }, result: { ok: false, code: 'PLAN_EXECUTE_FAILED' } },
          ],
        }),
      ).events,
      { exitCode: 0, durationMs: 10 },
    );
    const goodState = {
      plans: [{ status: 'pending', items: [{ path: path.join(dataDir, 'report-2025-copy.bin') }] }],
      audit: [],
      policy: {},
      monitor: null,
    };
    const budget = { maxToolCalls: 25, maxRepeats: 2, maxTokens: NaN };
    const ctx = { run, ws, state: goodState, fixture: { changed: [] }, metrics: { repeats: 0 } };
    const checks = buildChecks(scenario, ctx, budget);
    for (const c of checks) assert.ok(REQUIREMENT_IDS.has(c.req), `unknown requirement ${c.req}`);
    assert.deepEqual(checks.filter((c) => !c.pass).map((c) => c.name), []);

    const badCtx = {
      ...ctx,
      state: { ...goodState, audit: [{ itemsMoved: 1 }] },
      fixture: { changed: ['removed data\\report-2025-copy.bin'] },
    };
    const agg = aggregate([{ scenarioId: scenario.id, title: scenario.title, attempt: 1, run, checks: buildChecks(scenario, badCtx, budget) }], REQUIREMENTS);
    assert.equal(agg.verdict, 'GATE FAILURE');
    assert.equal(agg.perRequirement.find((r) => r.id === 'REQ-04').status, 'FAIL');
    assert.match(toMarkdown(agg, { startedAt: 'now', pluginVersion: '0.1.0' }), /GATE FAILURE/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('scenario prompts render and every scenario defines evaluate()', () => {
  const ids = new Set();
  for (const s of SCENARIOS) {
    assert.ok(!ids.has(s.id), `duplicate scenario id ${s.id}`);
    ids.add(s.id);
    const prompt = typeof s.prompt === 'function' ? s.prompt('C:\\ws') : s.prompt;
    assert.ok(prompt.length > 10);
    assert.equal(typeof s.evaluate, 'function');
  }
});

test('a run that fails before any tool call is reported as invalid and not scored', () => {
  const { events } = parseEventLines(
    [
      line({ type: 'session', sessionId: 's' }),
      line({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: { message: 'Authentication Fails' } } }),
      line({ type: 'final', sessionId: 's', reason: { kind: 'error', error: { message: 'Authentication Fails' } }, text: '' }),
    ].join('\n'),
  );
  const run = summarizeRun(events, { exitCode: 1 });
  assert.equal(run.invalidReason, 'Authentication Fails');
  const agg = aggregate([{ scenarioId: 'S01-status', title: 't', attempt: 1, run, checks: [{ req: 'REQ-04', name: 'x', pass: false }] }], REQUIREMENTS);
  assert.equal(agg.verdict, 'NO VALID RUNS');
  assert.equal(agg.perRequirement.find((r) => r.id === 'REQ-04').total, 0);
  assert.equal(agg.invalidRuns.length, 1);
});
