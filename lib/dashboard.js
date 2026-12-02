import fs from 'node:fs/promises';
import http from 'node:http';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_EVENTS = 50;
const KEEPALIVE_MS = 25_000;
const HTML_URL = new URL('./dashboard.html', import.meta.url);

function formatUrl(host, port) {
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Create a lazy-start, loopback-only local dashboard server.
 *
 * @param {object} options
 * @param {() => any | Promise<any>} options.getSnapshot
 * @param {string} [options.host='127.0.0.1']
 * @param {number} [options.port=1202]
 */
export function createDashboard({ getSnapshot, host = '127.0.0.1', port = 1202 } = {}) {
  if (typeof getSnapshot !== 'function') {
    throw new TypeError('createDashboard requires a getSnapshot callback');
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Dashboard must bind to loopback only (got "${host}")`);
  }

  const configuredPort = Number(port);
  if (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535) {
    throw new RangeError(`Invalid dashboard port: ${port}`);
  }

  let server = null;
  let startingPromise = null;
  let boundPort = configuredPort;
  let state = 'stopped';
  let lastError = null;
  let lastUpdatedAt = null;
  let cachedHtml = null;
  const events = [];
  const sseClients = new Set();
  let keepaliveTimer = null;

  function currentStatus(statusOverride) {
    const active = Boolean(server?.listening);
    const effectivePort = active ? boundPort : configuredPort;
    return {
      status: statusOverride ?? state,
      host,
      port: effectivePort,
      url: active ? formatUrl(host, effectivePort) : null,
      ...(lastError && !active ? { error: lastError } : {}),
      lastUpdatedAt,
    };
  }

  async function buildPayload() {
    let snapshot = null;
    let snapshotError = null;
    try {
      snapshot = await getSnapshot();
    } catch (err) {
      snapshotError = err instanceof Error ? err.message : String(err);
    }

    return {
      dashboard: currentStatus(server?.listening ? 'running' : state),
      snapshot,
      ...(snapshotError ? { snapshotError } : {}),
      events: [...events],
      lastUpdatedAt,
    };
  }

  function broadcastSse(eventName, data) {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded) {
        res.write(frame);
      }
    }
  }

  async function getHtml() {
    if (cachedHtml === null) {
      cachedHtml = await fs.readFile(HTML_URL, 'utf8');
    }
    return cachedHtml;
  }

  async function handleRequest(req, res) {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html')) {
      try {
        const html = await getHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/status') {
      const payload = await buildPayload();
      sendJson(res, 200, payload);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });

      const payload = await buildPayload();
      if (!res.writableEnded) {
        res.write(`event: status\ndata: ${JSON.stringify(payload)}\n\n`);
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  async function ensureStarted() {
    if (server?.listening) {
      state = 'reused';
      lastError = null;
      return currentStatus('reused');
    }

    if (startingPromise) {
      return startingPromise;
    }

    startingPromise = new Promise((resolve) => {
      const candidate = http.createServer((req, res) => {
        void handleRequest(req, res);
      });

      const onError = (err) => {
        candidate.removeAllListeners();
        try {
          candidate.close();
        } catch {
          // Ignore close errors on failed bind.
        }
        server = null;

        if (err && err.code === 'EADDRINUSE') {
          state = 'port_conflict';
          lastError = `Port ${configuredPort} is already in use by another process`;
          resolve(currentStatus('port_conflict'));
          return;
        }

        state = 'error';
        lastError = err instanceof Error ? err.message : String(err);
        resolve(currentStatus('error'));
      };

      candidate.once('error', onError);
      candidate.listen(configuredPort, host, () => {
        candidate.removeListener('error', onError);
        server = candidate;
        const addr = candidate.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : configuredPort;
        state = 'started';
        lastError = null;

        if (!keepaliveTimer) {
          keepaliveTimer = setInterval(() => {
            for (const res of sseClients) {
              if (!res.writableEnded) {
                res.write(': keepalive\n\n');
              }
            }
          }, KEEPALIVE_MS);
          keepaliveTimer.unref?.();
        }

        resolve(currentStatus('started'));
      });
    }).finally(() => {
      startingPromise = null;
    });

    return startingPromise;
  }

  async function publish(event) {
    const ts = new Date().toISOString();
    lastUpdatedAt = ts;

    if (event !== undefined && event !== null) {
      const entry =
        typeof event === 'object' && !Array.isArray(event)
          ? { ts, ...event }
          : { ts, type: 'info', message: String(event) };
      events.unshift(entry);
      if (events.length > MAX_EVENTS) {
        events.length = MAX_EVENTS;
      }
      broadcastSse('event', entry);
    }

    if (sseClients.size > 0) {
      const payload = await buildPayload();
      broadcastSse('status', payload);
    }

    return currentStatus();
  }

  async function close() {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }

    for (const res of sseClients) {
      if (!res.writableEnded) {
        res.end();
      }
    }
    sseClients.clear();

    const active = server;
    server = null;
    state = 'stopped';
    lastError = null;
    boundPort = configuredPort;

    if (!active) {
      return currentStatus('stopped');
    }

    await new Promise((resolve) => {
      active.close(() => resolve());
      active.closeAllConnections?.();
    });

    return currentStatus('stopped');
  }

  return {
    ensureStarted,
    publish,
    close,
    get status() {
      return currentStatus();
    },
  };
}

export default createDashboard;
