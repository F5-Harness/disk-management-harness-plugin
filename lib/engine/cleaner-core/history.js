import fs from 'node:fs';
import path from 'node:path';
import { resolveLegacyHistoryDir } from '../state-paths.js';

const MAX_BYTES = 512 * 1024;

export function historyDir(options = {}) {
  return resolveLegacyHistoryDir(options);
}

export function historyFile(options = {}) {
  return path.join(historyDir(options), 'history.jsonl');
}

const trim = (file) => {
  try {
    const stat = fs.statSync(file);
    if (stat.size <= MAX_BYTES) return;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
    const kept = lines.slice(Math.floor(lines.length / 2));
    fs.writeFileSync(file, `${kept.join('\n')}\n`, 'utf8');
  } catch {
    /* non-fatal */
  }
};

export function appendRun(record, options = {}) {
  try {
    const dir = historyDir(options);
    fs.mkdirSync(dir, { recursive: true });
    const file = historyFile(options);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    trim(file);
    return true;
  } catch {
    return false;
  }
}

export function readRuns(limit = 50, options = {}) {
  try {
    const text = fs.readFileSync(historyFile(options), 'utf8');
    const lines = text.split('\n').filter((line) => line.trim() !== '');
    const out = [];
    for (const line of lines.slice(-limit)) {
      try {
        const parsed = JSON.parse(line);
        if (parsed !== null && typeof parsed === 'object') out.push(parsed);
      } catch {
        /* skip torn line */
      }
    }
    return out.reverse();
  } catch {
    return [];
  }
}
