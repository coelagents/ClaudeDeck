/**
 * The hub's network surface.
 *
 *   GET  /            human-readable status page
 *   GET  /health      liveness probe, also used to detect an existing hub
 *   POST /rpc         local control plane (MCP server + hooks call this)
 *   WS   /deck        the T-Deck's connection
 *   UDP  :8788        discovery, so the device finds the hub with no config
 */

import http from 'node:http';
import dgram from 'node:dgram';
import os from 'node:os';

import { Hub } from './hub.js';
import { DISCOVERY_MAGIC, WS_PATH } from './protocol.js';
import { attachWebSocketServer } from './ws.js';

const RPC_BODY_LIMIT = 256 * 1024;

/**
 * Every operation the local control plane exposes. The MCP tools and the hook
 * handlers are both thin wrappers over this table.
 *
 * @type {Record<string, (hub: Hub, params: any) => any | Promise<any>>}
 */
export const RPC_METHODS = {
  status: (hub) => hub.status(),

  register: (hub, p) => hub.registerSession(p ?? {}).summary(),

  set_state: (hub, p) => hub.updateSession(p?.session, p ?? {}).summary(),

  log: (hub, p) => {
    hub.log(p?.session, p?.stream ?? 'system', String(p?.text ?? ''));
    return { ok: true, devices: hub.deviceCount };
  },

  notify: (hub, p) => ({
    ok: true,
    delivered: hub.notify(p?.session, {
      level: p?.level,
      text: String(p?.text ?? ''),
      buzz: p?.buzz,
    }),
    devices: hub.deviceCount,
  }),

  permission: (hub, p) =>
    hub.requestPermission({
      sessionId: p?.session,
      tool: String(p?.tool ?? 'Tool'),
      title: String(p?.title ?? p?.tool ?? 'Permission request'),
      detail: String(p?.detail ?? ''),
      risk: p?.risk,
      ruleKey: p?.ruleKey,
      options: Array.isArray(p?.options) ? p.options : undefined,
      timeoutMs: p?.timeoutMs,
      buzz: p?.buzz,
    }),

  ask: (hub, p) =>
    hub.ask({
      sessionId: p?.session,
      title: String(p?.title ?? 'ClaudeDeck'),
      placeholder: p?.placeholder,
      timeoutMs: p?.timeoutMs,
      buzz: p?.buzz,
    }),

  poll: (hub, p) => ({ messages: hub.drainInbox(p?.session) }),

  wait: async (hub, p) => ({
    messages: await hub.waitForInbox(p?.session, Number(p?.timeoutMs ?? 60_000)),
  }),

  interrupt_check: (hub, p) => ({ interrupt: hub.takeInterrupt(p?.session) }),

  clear: (hub) => {
    hub.broadcast('clear', {});
    return { ok: true };
  },

  hold: (hub, p) => {
    const session = hub.session(p?.session);
    session.hold = Boolean(p?.on);
    hub.pushState();
    return { ok: true, hold: session.hold };
  },

  prompt: (hub, p) => {
    // Injecting a prompt from the CLI behaves exactly like typing it on the deck.
    const session = hub.session(p?.session);
    const text = String(p?.text ?? '').trim();
    if (!text) return { ok: false, error: 'empty prompt' };
    session.push({ kind: 'prompt', text, at: Date.now() });
    hub.log(session.id, 'user', text);
    return { ok: true, queued: session.inbox.length };
  },
};

/**
 * Start the hub and its listeners.
 * @param {import('./config.js').Config} config
 * @returns {Promise<{hub: Hub, http: http.Server, port: number, close: () => Promise<void>}>}
 */
export async function startServer(config) {
  const hub = new Hub(config);

  const httpServer = http.createServer((req, res) => handleHttp(hub, config, req, res));
  const ws = attachWebSocketServer(httpServer, {
    path: WS_PATH,
    verify: (req) => {
      if (!config.token) return { ok: /** @type {true} */ (true) };
      const url = new URL(req.url ?? '/', 'http://localhost');
      const presented =
        url.searchParams.get('token') ??
        String(req.headers['x-claudedeck-token'] ?? '');
      if (presented === config.token) return { ok: /** @type {true} */ (true) };
      return { ok: /** @type {false} */ (false), status: 401, message: 'Unauthorized' };
    },
    onConnection: (conn) => {
      hub.addDevice(conn);
      // The device sends `hello` immediately; the welcome goes out from there.
    },
  });

  try {
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.port, config.host, () => {
        httpServer.removeListener('error', reject);
        resolve(undefined);
      });
    });
  } catch (err) {
    // Most often EADDRINUSE, which means another session already owns the hub.
    // Tear our half-built one down so the caller can attach to that one.
    ws.stop();
    httpServer.close();
    throw err;
  }

  const discovery = config.discovery ? startDiscovery(config) : null;

  const reaper = setInterval(() => hub.reapSessions(), 30 * 60_000);
  reaper.unref?.();

  return {
    hub,
    http: httpServer,
    port: /** @type {any} */ (httpServer.address())?.port ?? config.port,
    async close() {
      clearInterval(reaper);
      ws.stop();
      hub.shutdown();
      discovery?.close();
      await new Promise((resolve) => httpServer.close(() => resolve(undefined)));
    },
  };
}

/**
 * @param {Hub} hub
 * @param {import('./config.js').Config} config
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function handleHttp(hub, config, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, 200, { ok: true, service: 'claudedeck', devices: hub.deviceCount });
  }
  if (req.method === 'GET' && url.pathname === '/') {
    return statusPage(res, hub);
  }
  if (req.method === 'POST' && url.pathname === '/rpc') {
    return handleRpc(hub, config, req, res);
  }
  return json(res, 404, { ok: false, error: 'not found' });
}

/**
 * @param {Hub} hub
 * @param {import('./config.js').Config} config
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function handleRpc(hub, config, req, res) {
  // /rpc is the control plane: it can approve tool calls and inject prompts, so
  // it is loopback-only unless a token is configured.
  const remote = req.socket.remoteAddress ?? '';
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const token = String(req.headers['x-claudedeck-token'] ?? '');
  if (!isLocal && (!config.token || token !== config.token)) {
    return json(res, 403, { ok: false, error: 'rpc is loopback-only without a token' });
  }

  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > RPC_BODY_LIMIT) {
      aborted = true;
      json(res, 413, { ok: false, error: 'body too large' });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', async () => {
    if (aborted) return;
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      return json(res, 400, { ok: false, error: 'malformed JSON' });
    }
    const method = RPC_METHODS[String(body?.method ?? '')];
    if (!method) {
      return json(res, 400, { ok: false, error: `unknown method '${String(body?.method)}'` });
    }
    try {
      const result = await method(hub, body.params ?? {});
      return json(res, 200, { ok: true, result });
    } catch (err) {
      return json(res, 500, { ok: false, error: String(/** @type {Error} */ (err)?.message ?? err) });
    }
  });
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} payload */
function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** @param {http.ServerResponse} res @param {Hub} hub */
function statusPage(res, hub) {
  const status = hub.status();
  const lines = [
    'ClaudeDeck hub',
    '='.repeat(40),
    `uptime        ${status.uptime}s`,
    `decks         ${status.deviceCount}`,
    ...status.devices.map((d) => `  - ${d.name ?? '?'} @ ${d.address}`),
    `sessions      ${status.sessions.length}`,
    ...status.sessions.map(
      (s) => `  - ${s.id} [${s.status}] ${s.title} queued=${s.queued}${s.hold ? ' hold' : ''}`,
    ),
    `pending       ${status.pending.length}`,
    ...status.pending.map((p) => `  - ${p.kind}: ${p.title} (${Math.round(p.expiresIn / 1000)}s left)`),
    '',
    `LAN addresses: ${lanAddresses().join(', ') || 'none'}`,
  ];
  const body = lines.join('\n');
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Answer `CLAUDEDECK?` broadcasts so a freshly flashed device can find the hub
 * knowing only the WiFi credentials.
 * @param {import('./config.js').Config} config
 */
export function startDiscovery(config) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  socket.on('message', (msg, rinfo) => {
    if (!msg.toString('utf8').startsWith(DISCOVERY_MAGIC)) return;
    const reply = Buffer.from(
      JSON.stringify({
        service: 'claudedeck',
        proto: 1,
        port: config.port,
        host: lanAddresses()[0] ?? '',
        name: os.hostname(),
        auth: Boolean(config.token),
      }),
    );
    socket.send(reply, rinfo.port, rinfo.address);
  });

  socket.on('error', (err) => {
    process.stderr.write(`claudedeck: discovery disabled (${err.message})\n`);
    try {
      socket.close();
    } catch {
      /* already closed */
    }
  });

  socket.bind(config.discoveryPort, () => {
    try {
      socket.setBroadcast(true);
    } catch {
      /* not fatal: unicast replies still work */
    }
  });

  return socket;
}

/** Non-loopback IPv4 addresses, for the status page and discovery replies. */
export function lanAddresses() {
  /** @type {string[]} */
  const out = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}
