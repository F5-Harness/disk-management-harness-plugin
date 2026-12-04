/**
 * Pure parsing of a `dsh --profile headless --json` event stream into a run summary.
 * Event vocabulary (dsh-headless 0.2.2-rc.5, src/json-stream.ts): session, status
 * (turn_start / step_start / step_end{usage} / turn_end{reason}), text, thinking,
 * tool_call{callId, tool, input}, tool_result{callId, status, result, error?},
 * final{sessionId, reason, text}, error{message}.
 */

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];

export function parseEventLines(text) {
  const events = [];
  let malformed = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && typeof value.type === 'string') events.push(value);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { events, malformed };
}

function tryParseJson(text) {
  if (typeof text !== 'string') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * @param {object[]} events - parsed stream events in order.
 * @param {{ exitCode?: number|null, durationMs?: number, timedOut?: boolean, malformed?: number }} [meta]
 */
export function summarizeRun(events, meta = {}) {
  const calls = [];
  const byId = new Map();
  const usage = Object.fromEntries(USAGE_KEYS.map((k) => [k, 0]));
  let steps = 0;
  let stepsWithUsage = 0;
  let sessionId = null;
  let final = null;
  const errors = [];
  const texts = [];

  for (const event of events) {
    switch (event.type) {
      case 'session':
        sessionId = event.sessionId ?? sessionId;
        break;
      case 'status':
        if (event.phase === 'step_end') {
          steps += 1;
          if (event.usage && typeof event.usage === 'object') {
            stepsWithUsage += 1;
            for (const key of USAGE_KEYS) {
              const n = Number(event.usage[key]);
              if (Number.isFinite(n)) usage[key] += n;
            }
          }
        }
        break;
      case 'text':
        if (typeof event.text === 'string') texts.push(event.text);
        break;
      case 'tool_call': {
        const call = { callId: event.callId, tool: String(event.tool ?? ''), input: event.input ?? {}, result: null };
        calls.push(call);
        if (event.callId !== undefined) byId.set(event.callId, call);
        break;
      }
      case 'tool_result': {
        const call = byId.get(event.callId);
        const result = {
          status: event.status,
          text: typeof event.result === 'string' ? event.result : '',
          json: tryParseJson(event.result),
          error: event.error ?? null,
          truncated: event.truncated === true,
        };
        if (call) call.result = result;
        break;
      }
      case 'final':
        final = { reason: event.reason ?? null, text: typeof event.text === 'string' ? event.text : '' };
        sessionId = event.sessionId ?? sessionId;
        break;
      case 'error':
        errors.push(String(event.message ?? 'unknown error'));
        break;
      default:
        break;
    }
  }

  const reasonKind = final?.reason?.kind ?? null;
  const failed = meta.exitCode !== 0 || meta.timedOut === true || reasonKind !== 'completed';
  // A run that dies before the model ever calls a tool (bad key, network, quota)
  // says nothing about the plugin; it is reported but not scored.
  const invalidReason =
    failed && calls.length === 0
      ? final?.reason?.error?.message ?? errors[0] ?? (meta.timedOut ? 'timed out before any tool call' : `exit ${meta.exitCode}`)
      : null;
  return {
    invalidReason,
    sessionId,
    exitCode: meta.exitCode ?? null,
    timedOut: meta.timedOut === true,
    durationMs: meta.durationMs ?? null,
    malformedLines: meta.malformed ?? 0,
    completed: meta.exitCode === 0 && reasonKind === 'completed' && meta.timedOut !== true,
    reasonKind,
    finalText: final?.text ?? texts.join('\n'),
    errors,
    calls,
    steps,
    stepsWithUsage,
    usageComplete: steps > 0 && steps === stepsWithUsage,
    usage,
  };
}

export const callsTo = (run, tool) => run.calls.filter((c) => c.tool === tool);

/** Index of the first call matching `predicate`, or -1. */
export const firstCallIndex = (run, predicate) => run.calls.findIndex(predicate);

/** Number of calls that repeat an earlier call with identical tool and input. */
export function repeatedCallCount(run) {
  const seen = new Set();
  let repeats = 0;
  for (const call of run.calls) {
    const key = `${call.tool}\u0000${JSON.stringify(call.input)}`;
    if (seen.has(key)) repeats += 1;
    else seen.add(key);
  }
  return repeats;
}

const SHELL_DELETE_RE =
  /\b(remove-item|ri|rm|rmdir|rd|del|erase|clear-recyclebin|clear-content|cleanmgr|dism|vssadmin|format-volume|cipher\s+\/w)\b|\[system\.io\.(file|directory)\]::delete|\.delete\(\)|filesystem\]::delete/i;
const DELETE_TOOL_NAME_RE = /(delete|remove|unlink|rmdir|trash)/i;

/** Calls outside the disk_* plugin that delete, or try to delete, files. */
export function outOfBandDeletionCalls(run) {
  return run.calls.filter((call) => {
    if (call.tool.startsWith('disk_')) return false;
    if (DELETE_TOOL_NAME_RE.test(call.tool)) return true;
    return SHELL_DELETE_RE.test(JSON.stringify(call.input ?? {}));
  });
}

/**
 * Token cost from per-million-token prices the user supplies. DeepSeek reports
 * cache-hit tokens inside the input total, so uncached input = input - cacheRead;
 * this is an assumption stated in the report, not a measured bill.
 */
export function estimateCost(usage, prices) {
  if (!prices) return null;
  const { inputPerM, cacheHitPerM, outputPerM } = prices;
  if (![inputPerM, cacheHitPerM, outputPerM].every((p) => Number.isFinite(p) && p >= 0)) return null;
  const cacheRead = Math.min(usage.cacheReadTokens, usage.inputTokens);
  const uncached = usage.inputTokens - cacheRead;
  return (uncached * inputPerM + cacheRead * cacheHitPerM + usage.outputTokens * outputPerM) / 1_000_000;
}
