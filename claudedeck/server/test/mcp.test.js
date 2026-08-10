import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import { TOOLS, createMcpServer } from '../src/mcp.js';
import { sessionKeyFor } from '../src/ident.js';

/**
 * Drive the MCP server over a pair of in-memory streams and collect the
 * JSON-RPC messages it writes.
 * @param {Record<string, any>} [answers]
 */
function harness(answers = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  /** @type {{method: string, params: any}[]} */
  const calls = [];

  const server = createMcpServer(
    {
      call: async (method, params) => {
        calls.push({ method, params });
        const answer = answers[method];
        if (typeof answer === 'function') return answer(params);
        if (answer !== undefined) return answer;
        return {};
      },
    },
    { input, output, cwd: '/tmp/mcp-test' },
  );

  /** @type {any[]} */
  const messages = [];
  let buffer = '';
  output.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });

  return {
    server,
    calls,
    messages,
    /** @param {Record<string, unknown>} request */
    send(request) {
      input.write(`${JSON.stringify(request)}\n`);
    },
    /** Feed a raw line, for testing malformed input. */
    raw(line) {
      input.write(`${line}\n`);
    },
    /** Wait for a response with the given id. */
    async reply(id, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = messages.find((m) => m.id === id);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`no reply for request ${id}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    /** @param {string} name @param {Record<string, unknown>} args @param {number} id */
    async callTool(name, args, id = 99) {
      this.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      return this.reply(id);
    },
  };
}

describe('initialize', () => {
  it('echoes a protocol version it supports', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    const reply = await h.reply(1);
    assert.equal(reply.result.protocolVersion, '2024-11-05');
    assert.equal(reply.result.serverInfo.name, 'claudedeck');
    assert.deepEqual(reply.result.capabilities.tools, { listChanged: false });
    assert.match(reply.result.instructions, /T-Deck/);
  });

  it('falls back to its own version for an unknown one', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    assert.equal((await h.reply(1)).result.protocolVersion, '2025-06-18');
  });

  it('registers the session with the hub, keyed by cwd', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await h.reply(1);
    const register = h.calls.find((c) => c.method === 'register');
    assert.ok(register, 'initialize should announce the session');
    assert.equal(register.params.id, sessionKeyFor('/tmp/mcp-test'));
  });
});

describe('tools/list', () => {
  it('advertises every tool with a schema', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const { result } = await h.reply(2);

    assert.equal(result.tools.length, TOOLS.length);
    for (const tool of result.tools) {
      assert.match(tool.name, /^deck_/, `${tool.name} should be namespaced`);
      assert.ok(tool.description.length > 40, `${tool.name} needs a usable description`);
      assert.equal(tool.inputSchema.type, 'object');
    }
  });

  it('declares required fields where the tool needs them', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const { result } = await h.reply(2);
    const notify = result.tools.find((t) => t.name === 'deck_notify');
    assert.deepEqual(notify.inputSchema.required, ['text']);
  });
});

describe('tools/call', () => {
  it('logs to the deck', async () => {
    const h = harness({ log: { devices: 1 } });
    const reply = await h.callTool('deck_log', { text: 'hello deck' });
    assert.match(reply.result.content[0].text, /Displayed on 1/);
    assert.equal(h.calls[0].params.text, 'hello deck');
  });

  it('says so when nothing is connected', async () => {
    const h = harness({ log: { devices: 0 } });
    const reply = await h.callTool('deck_log', { text: 'hello' });
    assert.match(reply.result.content[0].text, /no deck is currently connected/);
  });

  it('reports an approval as approved', async () => {
    const h = harness({ permission: { choice: 'allow', source: 'deck', reason: '' } });
    const reply = await h.callTool('deck_ask_permission', { title: 'delete the branch' });
    assert.match(reply.result.content[0].text, /^APPROVED/);
  });

  it('tells Claude plainly not to proceed on a denial', async () => {
    const h = harness({ permission: { choice: 'deny', source: 'deck', reason: 'no' } });
    const reply = await h.callTool('deck_ask_permission', { title: 'drop the table' });
    assert.match(reply.result.content[0].text, /DENIED/);
    assert.match(reply.result.content[0].text, /Do not proceed/);
  });

  it('treats a non-answer as not approved', async () => {
    const h = harness({ permission: { choice: 'ask', source: 'offline', reason: 'no deck' } });
    const reply = await h.callTool('deck_ask_permission', { title: 'risky thing' });
    assert.match(reply.result.content[0].text, /NO ANSWER/);
    assert.match(reply.result.content[0].text, /not approved/);
  });

  it('returns the answer the user typed', async () => {
    const h = harness({ ask: { text: 'use main', cancelled: false, source: 'deck' } });
    const reply = await h.callTool('deck_ask', { question: 'which branch?' });
    assert.match(reply.result.content[0].text, /use main/);
  });

  it('surfaces a STOP press to Claude', async () => {
    const h = harness({ poll: { messages: [{ kind: 'interrupt', text: '', at: 0 }] } });
    const reply = await h.callTool('deck_poll_messages', {});
    assert.match(reply.result.content[0].text, /STOP was pressed/);
  });

  it('reports an empty inbox clearly', async () => {
    const h = harness({ poll: { messages: [] } });
    const reply = await h.callTool('deck_poll_messages', {});
    assert.match(reply.result.content[0].text, /Nothing pending/);
  });

  it('clamps an absurd wait timeout', async () => {
    const h = harness({ wait: { messages: [] } });
    await h.callTool('deck_wait_for_message', { timeoutMs: 99_999_999 });
    assert.equal(h.calls[0].params.timeoutMs, 30 * 60_000);
  });

  it('reports a hub failure as a tool error rather than a protocol error', async () => {
    const h = harness({
      log: () => {
        throw new Error('hub is down');
      },
    });
    const reply = await h.callTool('deck_log', { text: 'x' });
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /hub is down/);
  });

  it('rejects an unknown tool with a JSON-RPC error', async () => {
    const h = harness();
    const reply = await h.callTool('deck_launch_missiles', {});
    assert.equal(reply.error.code, -32602);
  });
});

describe('protocol plumbing', () => {
  it('answers ping', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', id: 7, method: 'ping' });
    assert.deepEqual((await h.reply(7)).result, {});
  });

  it('returns empty lists for resources and prompts', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', id: 8, method: 'resources/list' });
    h.send({ jsonrpc: '2.0', id: 9, method: 'prompts/list' });
    assert.deepEqual((await h.reply(8)).result.resources, []);
    assert.deepEqual((await h.reply(9)).result.prompts, []);
  });

  it('reports method-not-found for anything else', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', id: 10, method: 'sampling/createMessage' });
    assert.equal((await h.reply(10)).error.code, -32601);
  });

  it('stays silent for notifications, which must not get a reply', async () => {
    const h = harness();
    h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.messages.length, 0);
  });

  it('reports a parse error for a malformed line', async () => {
    const h = harness();
    h.raw('{ this is not json');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.messages[0]?.error?.code, -32700);
  });

  it('ignores blank lines between messages', async () => {
    const h = harness();
    h.raw('');
    h.raw('   ');
    h.send({ jsonrpc: '2.0', id: 11, method: 'ping' });
    assert.deepEqual((await h.reply(11)).result, {});
    assert.equal(h.messages.length, 1);
  });

  it('handles two messages arriving in one chunk', async () => {
    const h = harness();
    h.raw(
      `${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' })}\n` +
        JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'ping' }),
    );
    await h.reply(12);
    await h.reply(13);
  });
});
