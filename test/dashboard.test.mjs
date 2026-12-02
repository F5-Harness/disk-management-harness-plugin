import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createDashboard } from '../lib/dashboard.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('createDashboard enforces loopback host and getSnapshot callback', () => {
  assert.throws(() => createDashboard({}), /getSnapshot/);
  assert.throws(
    () => createDashboard({ getSnapshot: () => ({}), host: '0.0.0.0', port: 0 }),
    /loopback/i,
  );
});

test('lazy start, same-process reuse, HTTP view, /api/status, and close lifecycle', async () => {
  const fixture = {
    drives: [
      {
        drive: 'C:',
        label: 'System',
        totalBytes: 500 * 1024 ** 3,
        usedBytes: 300 * 1024 ** 3,
        freeBytes: 200 * 1024 ** 3,
        usedPercent: 60,
        freePercent: 40,
      },
    ],
  };

  const dashboard = createDashboard({
    getSnapshot: async () => fixture,
    host: '127.0.0.1',
    port: 0,
  });

  assert.equal(dashboard.status.status, 'stopped');
  assert.equal(dashboard.status.url, null);

  const started = await dashboard.ensureStarted();
  try {
    assert.equal(started.status, 'started');
    assert.equal(started.host, '127.0.0.1');
    assert.ok(started.port > 0);
    assert.equal(started.url, `http://127.0.0.1:${started.port}`);

    const reused = await dashboard.ensureStarted();
    assert.equal(reused.status, 'reused');
    assert.equal(reused.url, started.url);

    const htmlRes = await fetch(`${started.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /Disk Management Dashboard/);
    assert.match(html, /\/api\/events/);

    const statusRes = await fetch(`${started.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const body = await statusRes.json();
    assert.equal(body.snapshot.drives.length, 1);
    assert.equal(body.snapshot.drives[0].drive, 'C:');
    assert.equal(body.snapshot.drives[0].usedPercent, 60);
  } finally {
    const closed = await dashboard.close();
    assert.equal(closed.status, 'stopped');
    assert.equal(dashboard.status.url, null);
  }
});

test('foreign port conflict returns structured non-fatal status without killing foreign server', async () => {
  const foreign = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('foreign-ok');
  });

  await new Promise((resolve) => foreign.listen(0, '127.0.0.1', resolve));
  const occupiedPort = foreign.address().port;

  const dashboard = createDashboard({
    getSnapshot: () => ({ drives: [] }),
    host: '127.0.0.1',
    port: occupiedPort,
  });

  try {
    const result = await dashboard.ensureStarted();
    assert.equal(result.status, 'port_conflict');
    assert.equal(result.port, occupiedPort);
    assert.equal(result.url, null);
    assert.match(result.error || '', /already in use/i);
    assert.equal(dashboard.status.status, 'port_conflict');

    const foreignRes = await fetch(`http://127.0.0.1:${occupiedPort}/`);
    assert.equal(await foreignRes.text(), 'foreign-ok');
  } finally {
    await dashboard.close();
    await new Promise((resolve) => foreign.close(resolve));
  }
});

test('publish() broadcasts live SSE events and updates /api/status', async () => {
  let scanCount = 0;
  const dashboard = createDashboard({
    getSnapshot: () => ({
      drives: [{ drive: 'D:', totalBytes: 1000, usedBytes: 250, freeBytes: 750 }],
      refreshStatus: `scan-${scanCount}`,
    }),
    host: '127.0.0.1',
    port: 0,
  });

  const started = await dashboard.ensureStarted();
  const controller = new AbortController();

  try {
    const sseRes = await fetch(`${started.url}/api/events`, { signal: controller.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    async function readUntil(substring) {
      const deadline = Date.now() + 3000;
      while (!buffer.includes(substring)) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for "${substring}" in SSE stream:\n${buffer}`);
        }
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    }

    await readUntil('event: status');

    scanCount = 1;
    await dashboard.publish({ type: 'scan', message: 'Scanned D: drive' });
    await readUntil('Scanned D: drive');
    await readUntil('scan-1');

    const statusRes = await fetch(`${started.url}/api/status`);
    const statusJson = await statusRes.json();
    assert.ok(statusJson.lastUpdatedAt);
    assert.equal(statusJson.events[0].type, 'scan');
    assert.equal(statusJson.events[0].message, 'Scanned D: drive');
  } finally {
    controller.abort();
    await dashboard.close();
  }
});

test('DSH skills cover triage, safe cache, duplicate/dev review, approval/audit, and monitoring', () => {
  for (const name of [
    'disk-cleanup',
    'disk-triage',
    'safe-cache-cleanup',
    'duplicate-dev-review',
    'cleanup-approval-audit',
    'disk-monitoring',
  ]) {
    const file = path.join(ROOT, 'skills', name, 'SKILL.md');
    assert.ok(fs.existsSync(file), `Missing skill: ${name}`);
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /127\.0\.0\.1:1202/);
  }
});

test('dashboard.html normalizeDrive supports real DriveInfo {root,total,free,used} and aliases', () => {
  const html = fs.readFileSync(path.join(ROOT, 'lib', 'dashboard.html'), 'utf8');
  const normMatch = html.match(/function normalizeDrive\(d\) \{[\s\S]*?\n    \}/);
  const fmtMatch = html.match(/function formatBytes\(bytes\) \{[\s\S]*?\n    \}/);
  assert.ok(normMatch && fmtMatch, 'normalizeDrive and formatBytes must exist in dashboard.html');

  const { normalizeDrive, formatBytes } = new Function(
    `${fmtMatch[0]}; ${normMatch[0]}; return { normalizeDrive, formatBytes };`,
  )();

  const realDrive = normalizeDrive({
    root: 'C:\\',
    total: 500 * 1024 ** 3,
    used: 300 * 1024 ** 3,
    free: 200 * 1024 ** 3,
  });
  assert.equal(realDrive.name, 'C:\\');
  assert.equal(formatBytes(realDrive.cap), '500.0 GB');
  assert.equal(formatBytes(realDrive.free), '200.0 GB');
  assert.equal(realDrive.usedPct, 60);
  assert.equal(realDrive.freePct, 40);

  const aliasDrive = normalizeDrive({
    drive: 'D:',
    totalBytes: 1000 * 1024 ** 3,
    usedBytes: 250 * 1024 ** 3,
    freeBytes: 750 * 1024 ** 3,
  });
  assert.equal(aliasDrive.name, 'D:');
  assert.equal(formatBytes(aliasDrive.cap), '1000.0 GB');
  assert.equal(formatBytes(aliasDrive.free), '750.0 GB');
  assert.equal(aliasDrive.usedPct, 25);
});
