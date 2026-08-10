/**
 * Talking to the hub from a short-lived process (a hook, the CLI) or from the
 * MCP server.
 *
 * There is deliberately no separate daemon to start: whoever gets to the port
 * first owns the hub, and everyone else becomes a client of it. That makes
 * `claudedeck mcp` in a fresh Claude Code session Just Work, while a second
 * concurrent session shares the first one's deck connection.
 */

import http from 'node:http';

/**
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @param {{port: number, token?: string, host?: string, timeoutMs?: number}} options
 * @returns {Promise<any>}
 */
export function rpc(method, params, options) {
  const body = JSON.stringify({ method, params });
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: options.host ?? '127.0.0.1',
        port: options.port,
        path: '/rpc',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...(options.token ? { 'x-claudedeck-token': options.token } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            reject(new Error(`hub returned non-JSON (HTTP ${res.statusCode})`));
            return;
          }
          if (parsed?.ok) resolve(parsed.result);
          else reject(new Error(parsed?.error ?? `hub error (HTTP ${res.statusCode})`));
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('hub request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * @param {{port: number, host?: string}} options
 * @returns {Promise<boolean>}
 */
export function hubIsRunning(options) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: options.host ?? '127.0.0.1',
        port: options.port,
        path: '/health',
        method: 'GET',
        timeout: 1500,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/**
 * Become the hub if the port is free, otherwise attach to the one already
 * listening.
 *
 * @param {import('./config.js').Config} config
 * @returns {Promise<{mode: 'owner' | 'client', call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>, close: () => Promise<void>}>}
 */
export async function connectOrHost(config) {
  const { startServer } = await import('./server.js');
  const { RPC_METHODS } = await import('./server.js');

  try {
    const server = await startServer(config);
    return {
      mode: 'owner',
      call: async (method, params = {}) => {
        const fn = RPC_METHODS[method];
        if (!fn) throw new Error(`unknown method '${method}'`);
        return fn(server.hub, params);
      },
      close: () => server.close(),
    };
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code !== 'EADDRINUSE' && code !== 'EACCES') throw err;
  }

  if (!(await hubIsRunning({ port: config.port }))) {
    throw new Error(
      `port ${config.port} is in use but does not look like a ClaudeDeck hub; ` +
        `set CLAUDEDECK_PORT to a free port`,
    );
  }

  return {
    mode: 'client',
    call: (method, params = {}, timeoutMs) =>
      rpc(method, params, { port: config.port, token: config.token, timeoutMs }),
    close: async () => {},
  };
}
