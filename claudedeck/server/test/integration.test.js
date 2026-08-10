/**
 * End-to-end coverage over real sockets: a fake deck speaks WebSocket to the
 * hub while a fake Claude Code session drives it over the local RPC endpoint,
 * exactly as the firmware and the hooks do.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { DEFAULTS } from '../src/config.js';
import { rpc } from '../src/client.js';
import { startServer } from '../src/server.js';
import { connect } from '../testkit/wsclient.js';

/** @param {Partial<import('../src/config.js').Config>} [overrides] */
async function boot(overrides = {}) {
  // port 0 lets the OS pick a free one, so tests never collide with a real hub.
  const config = { ...DEFAULTS, host: '127.0.0.1', port: 0, discovery: false, ...overrides };
  const server = await startServer(config);
  return { server, port: server.port, config };
}

describe('deck over websocket', () => {
  /** @type {Awaited<ReturnType<typeof boot>>} */ let ctx;

  before(async () => {
    ctx = await boot();
  });
  after(async () => {
    await ctx.server.close();
  });

  it('completes the upgrade and answers hello', async () => {
    const deck = await connect({ port: ctx.port });
    deck.send('hello', { name: 'T-Deck', fw: '1.0.0' });
    const welcome = await deck.next('welcome');
    assert.equal(welcome.d.server, 'claudedeck');
    deck.close();
  });

  it('refuses an upgrade on the wrong path', async () => {
    await assert.rejects(connect({ port: ctx.port, path: '/nope' }), /upgrade refused/);
  });

  it('delivers a log line pushed over RPC', async () => {
    const deck = await connect({ port: ctx.port });
    deck.send('hello', { name: 'T-Deck' });
    await deck.next('welcome');

    await rpc('log', { session: 'itest', stream: 'assistant', text: 'building...' }, { port: ctx.port });
    // The active session is whichever registered first; point the deck at ours.
    const line = await deck.next('log');
    assert.equal(typeof line.d.text, 'string');
    deck.close();
  });

  it('round-trips a permission request and its decision', async () => {
    const deck = await connect({ port: ctx.port });
    deck.send('hello', { name: 'T-Deck' });
    await deck.next('welcome');

    const pending = rpc(
      'permission',
      { session: 'perm', tool: 'Bash', title: 'rm -rf build', detail: 'rm -rf build' },
      { port: ctx.port, timeoutMs: 10_000 },
    );

    const request = await deck.next('permission');
    assert.equal(request.d.tool, 'Bash');
    assert.equal(request.d.buzz, 'alert');
    deck.send('decision', { reqId: request.d.reqId, choice: 'deny', reason: 'nope' });

    const outcome = await pending;
    assert.equal(outcome.choice, 'deny');
    assert.equal(outcome.reason, 'nope');
    deck.close();
  });

  it('queues a prompt typed on the deck for the session to collect', async () => {
    const deck = await connect({ port: ctx.port });
    deck.send('hello', { name: 'T-Deck' });
    await deck.next('welcome');

    deck.send('prompt', { text: 'deploy to staging', session: 'driven' });
    const ack = await deck.next('result');
    assert.equal(ack.d.ok, true);

    const polled = await rpc('poll', { session: 'driven' }, { port: ctx.port });
    assert.equal(polled.messages[0].text, 'deploy to staging');
    deck.close();
  });

  it('answers a UDP-less discovery probe over HTTP health', async () => {
    const response = await fetch(`http://127.0.0.1:${ctx.port}/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).service, 'claudedeck');
  });

  it('serves a human-readable status page', async () => {
    const response = await fetch(`http://127.0.0.1:${ctx.port}/`);
    assert.match(await response.text(), /ClaudeDeck hub/);
  });

  it('rejects an unknown RPC method', async () => {
    await assert.rejects(rpc('destroy_everything', {}, { port: ctx.port }), /unknown method/);
  });
});

describe('authentication', () => {
  it('refuses a deck that does not present the configured token', async () => {
    const ctx = await boot({ token: 'sekrit' });
    try {
      await assert.rejects(connect({ port: ctx.port }), /upgrade refused/);
      const deck = await connect({ port: ctx.port, path: '/deck?token=sekrit' });
      deck.send('hello', { name: 'T-Deck' });
      assert.equal((await deck.next('welcome')).d.server, 'claudedeck');
      deck.close();
    } finally {
      await ctx.server.close();
    }
  });
});
