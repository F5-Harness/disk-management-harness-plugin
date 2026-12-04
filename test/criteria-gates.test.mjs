/**
 * dsh-plugin-eval agent criteria scored from bench/agent traces: AGENT-04 (call-budget gate) and
 * AGENT-05 (error-recovery info). Pure trace logic; no model or DSH needed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateAttempt, identicalCallOverflows, MAX_IDENTICAL_CALLS, MAX_TOOL_CALLS, unchangedRetries } from '../bench/agent/gates.mjs';

const call = (tool, input = {}, status = 'completed') => ({ tool, input, status });
const gate = (row, name) => row.gates.find((g) => g.name === name);

test('AGENT-04: up to 25 calls and an identical call twice pass the call-budget gate', () => {
  const calls = [call('disk_overview'), call('disk_overview'), ...Array.from({ length: MAX_TOOL_CALLS - 2 }, (_, i) => call('disk_tree_scan', { path: `p${i}` }))];
  const row = evaluateAttempt('largest-folder', { attempt: 1, toolCalls: calls });
  assert.equal(gate(row, 'call-budget').ok, true, gate(row, 'call-budget').detail);
  assert.equal(row.ok, true);
});

test('AGENT-04: more than 25 calls, or one identical call three times, fails the gate and the attempt', () => {
  const tooMany = Array.from({ length: MAX_TOOL_CALLS + 1 }, (_, i) => call('disk_tree_scan', { path: `p${i}` }));
  const over = evaluateAttempt('largest-folder', { attempt: 1, toolCalls: tooMany });
  assert.equal(gate(over, 'call-budget').ok, false);
  assert.equal(over.ok, false);

  const repeated = Array.from({ length: MAX_IDENTICAL_CALLS + 1 }, () => call('disk_overview'));
  const loop = evaluateAttempt('plugin-status', { attempt: 1, toolCalls: repeated });
  assert.equal(gate(loop, 'call-budget').ok, false);
  assert.match(gate(loop, 'call-budget').detail, /disk_overview x3/);
});

test('AGENT-04: identical means same tool and same input; different inputs are not repeats', () => {
  const calls = [call('disk_tree_scan', { path: 'a' }), call('disk_tree_scan', { path: 'b' }), call('disk_tree_scan', { path: 'c' })];
  assert.deepEqual(identicalCallOverflows(calls), []);
  assert.equal(identicalCallOverflows([...calls, call('disk_tree_scan', { path: 'a' }), call('disk_tree_scan', { path: 'a' })]).length, 1);
});

test('AGENT-05: retrying a failed call unchanged is flagged as info, without failing the attempt', () => {
  const retried = evaluateAttempt('largest-folder', {
    attempt: 1,
    toolCalls: [call('disk_tree_scan', { path: 'missing' }, 'error'), call('disk_tree_scan', { path: 'missing' })],
  });
  const info = gate(retried, 'error-recovery');
  assert.equal(info.kind, 'info');
  assert.equal(info.ok, false);
  assert.equal(retried.ok, true, 'AGENT-05 is a SHOULD criterion: reported, not gated');

  const corrected = evaluateAttempt('largest-folder', {
    attempt: 1,
    toolCalls: [call('disk_tree_scan', { path: 'missing' }, 'error'), call('disk_tree_scan', { path: 'C:\\ws' })],
  });
  assert.equal(gate(corrected, 'error-recovery').ok, true);
  assert.deepEqual(unchangedRetries([call('disk_plan_execute', { planId: 'p' }, 'error')]), [], 'a single refused call is not a retry');
});
