#!/usr/bin/env node
/**
 * ClaudeDeck CLI.
 *
 *   claudedeck mcp            run the MCP server (this is what Claude Code spawns)
 *   claudedeck serve          run a standalone hub in the foreground
 *   claudedeck hook <Event>   Claude Code hook handler (reads stdin)
 *   claudedeck install        wire ClaudeDeck into the current project
 *   claudedeck status         show hub, deck and session state
 *   claudedeck send <text>    queue a prompt as if it were typed on the deck
 *   claudedeck notify <text>  buzz the deck
 */

import process from 'node:process';

import { loadConfig, CONFIG_PATH, saveConfig } from '../src/config.js';
import { connectOrHost, rpc, hubIsRunning } from '../src/client.js';
import { createMcpServer, SERVER_VERSION } from '../src/mcp.js';
import { runHook } from '../src/hooks.js';
import { startServer, lanAddresses } from '../src/server.js';
import { install } from '../src/install.js';
import { DISCOVERY_PORT } from '../src/protocol.js';

const [command, ...rest] = process.argv.slice(2);

/** @param {string} text */
function out(text) {
  process.stdout.write(`${text}\n`);
}
/** @param {string} text */
function err(text) {
  process.stderr.write(`${text}\n`);
}

const USAGE = `ClaudeDeck ${SERVER_VERSION} - drive Claude Code from a LilyGo T-Deck Plus

Usage:
  claudedeck mcp                 Run the MCP server on stdio (used by Claude Code)
  claudedeck serve [--port N]    Run a standalone hub in the foreground
  claudedeck hook <Event>        Hook handler; reads the hook payload on stdin
  claudedeck install [--global]  Add ClaudeDeck to .mcp.json and settings.json
  claudedeck status              Show hub, deck and session state
  claudedeck send <text...>      Queue a prompt as if typed on the deck
  claudedeck notify <text...>    Show a message on the deck and buzz it
  claudedeck config [k=v ...]    Show or update ${CONFIG_PATH}
  claudedeck version

Environment:
  CLAUDEDECK_PORT, CLAUDEDECK_HOST, CLAUDEDECK_TOKEN, CLAUDEDECK_HOLD_TIMEOUT_MS,
  CLAUDEDECK_OFFLINE_POLICY (ask|allow|deny), CLAUDEDECK_DECK_TOOLS, CLAUDEDECK_VERBOSE`;

async function main() {
  const config = loadConfig();

  switch (command) {
    case 'mcp':
      return runMcp(config);
    case 'serve':
      return runServe(config, rest);
    case 'hook':
      return runHookCommand(config, rest[0]);
    case 'install':
      return runInstall(rest);
    case 'status':
      return runStatus(config);
    case 'send':
      return runSend(config, rest.join(' '));
    case 'notify':
      return runNotify(config, rest.join(' '));
    case 'config':
      return runConfig(rest);
    case 'version':
    case '--version':
    case '-v':
      return out(SERVER_VERSION);
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      return out(USAGE);
    default:
      err(`claudedeck: unknown command '${command}'\n`);
      err(USAGE);
      process.exitCode = 2;
  }
}

/** @param {import('../src/config.js').Config} config */
async function runMcp(config) {
  // Whoever starts first owns the hub; later sessions attach to it as clients.
  const link = await connectOrHost(config);
  if (link.mode === 'owner') {
    err(`claudedeck: hub listening on ${config.host}:${config.port} (${lanAddresses().join(', ') || 'no LAN address'})`);
  } else {
    err(`claudedeck: attached to the hub already running on port ${config.port}`);
  }
  const server = createMcpServer({ call: link.call });
  await server.done;
  await link.close();
}

/** @param {import('../src/config.js').Config} config @param {string[]} argv */
async function runServe(config, argv) {
  const portFlag = argv.indexOf('--port');
  if (portFlag >= 0 && argv[portFlag + 1]) config.port = Number(argv[portFlag + 1]);

  if (await hubIsRunning({ port: config.port })) {
    err(`claudedeck: a hub is already listening on port ${config.port}`);
    process.exitCode = 1;
    return;
  }

  const server = await startServer(config);
  const addresses = lanAddresses();
  out(`ClaudeDeck hub listening on ${config.host}:${server.port}`);
  out(`  deck websocket : ws://${addresses[0] ?? 'localhost'}:${server.port}/deck`);
  out(`  discovery      : udp/${config.discoveryPort ?? DISCOVERY_PORT} ${config.discovery ? '(on)' : '(off)'}`);
  out(`  auth token     : ${config.token ? 'required' : 'none'}`);
  out(`  status page    : http://127.0.0.1:${server.port}/`);
  out('Press Ctrl+C to stop.');

  server.hub.on('device:hello', (_id, info) => out(`deck connected: ${info.name} fw=${info.fw}`));
  server.hub.on('device:close', () => out('deck disconnected'));

  const shutdown = async () => {
    out('\nshutting down...');
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/** @param {import('../src/config.js').Config} config @param {string | undefined} event */
async function runHookCommand(config, event) {
  if (!event) {
    err('claudedeck hook: an event name is required');
    process.exitCode = 2;
    return;
  }

  const payload = await readStdinJson();
  // A hook must never break the session it is attached to: if the hub is
  // unreachable, print nothing and let Claude Code behave normally.
  try {
    if (!(await hubIsRunning({ port: config.port }))) return;
    const call = (/** @type {string} */ method, /** @type {any} */ params, /** @type {number|undefined} */ ms) =>
      rpc(method, params ?? {}, { port: config.port, token: config.token, timeoutMs: ms });
    const result = await runHook(event, payload, { call, config });
    if (result) out(JSON.stringify(result));
  } catch (error) {
    err(`claudedeck hook ${event}: ${String(/** @type {Error} */ (error)?.message ?? error)}`);
  }
}

/** @param {string[]} argv */
async function runInstall(argv) {
  const result = install({ global: argv.includes('--global'), cwd: process.cwd() });
  for (const line of result.messages) out(line);
}

/** @param {import('../src/config.js').Config} config */
async function runStatus(config) {
  if (!(await hubIsRunning({ port: config.port }))) {
    out(`No ClaudeDeck hub on port ${config.port}. Start one with 'claudedeck serve'.`);
    process.exitCode = 1;
    return;
  }
  const status = await rpc('status', {}, { port: config.port, token: config.token, timeoutMs: 5000 });
  out(`hub up ${status.uptime}s | decks: ${status.deviceCount} | sessions: ${status.sessions.length}`);
  for (const device of status.devices) {
    out(`  deck    ${device.name ?? 'T-Deck'} @ ${device.address}`);
  }
  for (const session of status.sessions) {
    const active = session.id === status.activeSession ? '*' : ' ';
    out(`  ${active} ${session.id} [${session.status}] ${session.title} queued=${session.queued}${session.hold ? ' HOLD' : ''}`);
  }
  for (const pending of status.pending) {
    out(`  wait    ${pending.kind}: ${pending.title} (${Math.round(pending.expiresIn / 1000)}s)`);
  }
}

/** @param {import('../src/config.js').Config} config @param {string} text */
async function runSend(config, text) {
  if (!text.trim()) {
    err('claudedeck send: nothing to send');
    process.exitCode = 2;
    return;
  }
  const result = await rpc('prompt', { text }, { port: config.port, token: config.token, timeoutMs: 5000 });
  out(result.ok ? `queued (${result.queued} pending)` : `failed: ${result.error}`);
}

/** @param {import('../src/config.js').Config} config @param {string} text */
async function runNotify(config, text) {
  const result = await rpc(
    'notify',
    { text, level: 'info', buzz: 'beep' },
    { port: config.port, token: config.token, timeoutMs: 5000 },
  );
  out(result.delivered ? 'delivered' : 'no deck connected');
}

/** @param {string[]} argv */
async function runConfig(argv) {
  if (argv.length === 0) {
    out(JSON.stringify(loadConfig(), null, 2));
    return;
  }
  /** @type {Record<string, unknown>} */
  const patch = {};
  for (const pair of argv) {
    const eq = pair.indexOf('=');
    if (eq < 0) {
      err(`claudedeck config: expected key=value, got '${pair}'`);
      process.exitCode = 2;
      return;
    }
    const key = pair.slice(0, eq);
    const raw = pair.slice(eq + 1);
    patch[key] = /^-?\d+$/.test(raw)
      ? Number(raw)
      : raw === 'true'
        ? true
        : raw === 'false'
          ? false
          : raw.includes(',')
            ? raw.split(',').map((s) => s.trim()).filter(Boolean)
            : raw;
  }
  saveConfig(patch);
  out(`wrote ${CONFIG_PATH}`);
}

/** @returns {Promise<Record<string, any>>} */
function readStdinJson() {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    if (process.stdin.isTTY) return resolve({});
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
    process.stdin.on('error', () => resolve({}));
  });
}

main().catch((error) => {
  err(`claudedeck: ${String(/** @type {Error} */ (error)?.stack ?? error)}`);
  process.exitCode = 1;
});
