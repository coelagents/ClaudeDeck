import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it, beforeEach } from 'node:test';

import { DEFAULTS } from '../src/config.js';
import { Hub, shortenPath } from '../src/hub.js';
import { decode, encode } from '../src/protocol.js';

/** A stand-in for a connected T-Deck that records what the hub sends it. */
class FakeDeck extends EventEmitter {
  constructor() {
    super();
    this.remoteAddress = '192.168.1.50';
    this.closed = false;
    this.lastPongAt = Date.now();
    /** @type {{t: string, d: Record<string, any>}[]} */
    this.sent = [];
  }

  send(raw) {
    const result = decode(raw);
    if (!result.ok) throw new Error(`hub sent an invalid frame: ${result.error}`);
    this.sent.push({ t: result.msg.t, d: result.msg.d });
    return true;
  }

  close() {
    this.closed = true;
    this.emit('close');
  }

  /** Simulate the device sending a message to the hub. */
  receive(type, data = {}) {
    this.emit('message', encode(type, data));
  }

  /** @param {string} type */
  ofType(type) {
    return this.sent.filter((m) => m.t === type);
  }

  /** @param {string} type */
  last(type) {
    const matches = this.ofType(type);
    return matches[matches.length - 1];
  }
}

/** @param {Partial<import('../src/config.js').Config>} [overrides] */
function makeHub(overrides = {}) {
  return new Hub({ ...DEFAULTS, ...overrides });
}

describe('sessions', () => {
  it('creates a session on demand and makes the first one active', () => {
    const hub = makeHub();
    const session = hub.registerSession({ id: 'p1', cwd: '/tmp/project', title: 'project' });
    assert.equal(session.id, 'p1');
    assert.equal(hub.activeSessionId, 'p1');
    assert.equal(hub.activeSession()?.id, 'p1');
  });

  it('refreshes an existing session rather than duplicating it', () => {
    const hub = makeHub();
    hub.registerSession({ id: 'p1', cwd: '/a' });
    hub.registerSession({ id: 'p1', title: 'renamed' });
    assert.equal(hub.sessions.size, 1);
    assert.equal(hub.sessions.get('p1').title, 'renamed');
    assert.equal(hub.sessions.get('p1').cwd, '/a');
  });

  it('clamps an unknown status instead of storing it', () => {
    const hub = makeHub();
    hub.registerSession({ id: 'p1' });
    hub.updateSession('p1', { status: 'nonsense' });
    assert.equal(hub.sessions.get('p1').status, 'idle');
    hub.updateSession('p1', { status: 'tool' });
    assert.equal(hub.sessions.get('p1').status, 'tool');
  });

  it('shortens paths to the last two segments for the deck', () => {
    assert.equal(shortenPath('/home/user/code/my-project'), 'code/my-project');
    assert.equal(shortenPath('/'), '/');
  });
});

describe('device handshake', () => {
  /** @type {Hub} */ let hub;
  /** @type {FakeDeck} */ let deck;

  beforeEach(() => {
    hub = makeHub();
    deck = new FakeDeck();
    hub.addDevice(deck);
  });

  it('answers hello with welcome, scrollback and state', () => {
    hub.registerSession({ id: 'p1', cwd: '/tmp/demo' });
    hub.log('p1', 'assistant', 'earlier line');

    deck.receive('hello', { name: 'T-Deck', fw: '1.0.0', dev: 't-deck-plus' });

    assert.equal(deck.ofType('welcome').length, 1);
    assert.equal(deck.last('welcome').d.server, 'claudedeck');
    const replayed = deck.ofType('log').filter((m) => m.d.replay);
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].d.text, 'earlier line');
    assert.equal(deck.ofType('state').length, 1);
  });

  it('answers ping with pong', () => {
    deck.receive('ping');
    assert.equal(deck.ofType('pong').length, 1);
  });

  it('reports an error for an unknown message type', () => {
    deck.receive('nonsense');
    assert.equal(deck.last('result').d.ok, false);
  });

  it('reports an error for a malformed frame without throwing', () => {
    deck.emit('message', '{oops');
    assert.equal(deck.last('result').d.ok, false);
  });

  it('forgets the device when it disconnects', () => {
    assert.equal(hub.deviceCount, 1);
    deck.close();
    assert.equal(hub.deviceCount, 0);
  });
});

describe('terminal logging', () => {
  it('sanitises text and keeps scrollback bounded', () => {
    const hub = makeHub();
    hub.registerSession({ id: 'p1' });
    hub.log('p1', 'assistant', '\x1b[32mgreen\x1b[0m');
    assert.equal(hub.sessions.get('p1').scrollback[0].text, 'green');

    for (let i = 0; i < 500; i++) hub.log('p1', 'assistant', `line ${i}`);
    const scrollback = hub.sessions.get('p1').scrollback;
    assert.ok(scrollback.length <= 200, `scrollback grew to ${scrollback.length}`);
    assert.equal(scrollback[scrollback.length - 1].text, 'line 499');
  });

  it('falls back to the system stream for an unknown stream name', () => {
    const hub = makeHub();
    hub.registerSession({ id: 'p1' });
    hub.log('p1', 'bogus', 'text');
    assert.equal(hub.sessions.get('p1').scrollback[0].stream, 'system');
  });

  it('does not broadcast lines from a session the deck is not viewing', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    hub.registerSession({ id: 'p1' });
    hub.registerSession({ id: 'p2' });
    deck.sent.length = 0;

    hub.log('p2', 'assistant', 'background work');
    assert.equal(deck.ofType('log').length, 0);

    hub.log('p1', 'assistant', 'foreground work');
    assert.equal(deck.ofType('log').length, 1);
  });
});

describe('permission requests', () => {
  it('resolves with the choice the deck sends', async () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);

    const pending = hub.requestPermission({ sessionId: 'p1', tool: 'Bash', title: 'rm -rf build' });
    const request = deck.last('permission');
    assert.equal(request.d.tool, 'Bash');
    assert.equal(request.d.buzz, 'alert');
    assert.equal(request.d.options.length, 3);

    deck.receive('decision', { reqId: request.d.reqId, choice: 'allow' });
    const outcome = await pending;
    assert.equal(outcome.choice, 'allow');
    assert.equal(outcome.source, 'deck');
    assert.equal(hub.pending.size, 0);
  });

  it('remembers allow_always for the rest of the session', async () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);

    const first = hub.requestPermission({ sessionId: 'p1', tool: 'Bash', title: 'ls' });
    deck.receive('decision', { reqId: deck.last('permission').d.reqId, choice: 'allow_always' });
    await first;

    const second = await hub.requestPermission({ sessionId: 'p1', tool: 'Bash', title: 'ls again' });
    assert.equal(second.choice, 'allow');
    assert.equal(second.source, 'auto');
    // The second request never reached the deck.
    assert.equal(deck.ofType('permission').length, 1);
  });

  it('scopes allow_always to the session that granted it', async () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);

    const first = hub.requestPermission({ sessionId: 'p1', tool: 'Bash', title: 'ls' });
    deck.receive('decision', { reqId: deck.last('permission').d.reqId, choice: 'allow_always' });
    await first;

    const other = hub.requestPermission({ sessionId: 'p2', tool: 'Bash', title: 'ls' });
    assert.equal(deck.ofType('permission').length, 2, 'the other session must still ask');
    deck.receive('decision', { reqId: deck.last('permission').d.reqId, choice: 'deny' });
    assert.equal((await other).choice, 'deny');
  });

  it('applies the offline policy when no deck is connected', async () => {
    const asking = await makeHub({ offlinePolicy: 'ask' }).requestPermission({ tool: 'Bash', title: 'x' });
    assert.equal(asking.choice, 'ask');
    assert.equal(asking.source, 'offline');

    const denying = await makeHub({ offlinePolicy: 'deny' }).requestPermission({ tool: 'Bash', title: 'x' });
    assert.equal(denying.choice, 'deny');
  });

  it('falls back to the timeout policy when nobody answers', async () => {
    const hub = makeHub({ permissionTimeoutMs: 1000, timeoutPolicy: 'deny' });
    const deck = new FakeDeck();
    hub.addDevice(deck);

    const outcome = await hub.requestPermission({ tool: 'Bash', title: 'slow' });
    assert.equal(outcome.choice, 'deny');
    assert.equal(outcome.source, 'timeout');
    assert.equal(deck.last('cancel').d.reason, 'timeout');
  });

  it('ignores a decision for an unknown request id', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    assert.doesNotThrow(() => deck.receive('decision', { reqId: 'nope', choice: 'allow' }));
  });

  it('re-sends an outstanding request to a deck that reconnects', async () => {
    const hub = makeHub({ permissionTimeoutMs: 60_000 });
    const first = new FakeDeck();
    hub.addDevice(first);
    const pending = hub.requestPermission({ tool: 'Bash', title: 'still waiting' });

    const second = new FakeDeck();
    hub.addDevice(second);
    second.receive('hello', { name: 'T-Deck' });

    const resent = second.last('permission');
    assert.equal(resent.d.resent, true);
    assert.equal(resent.d.title, 'still waiting');

    second.receive('decision', { reqId: resent.d.reqId, choice: 'deny' });
    assert.equal((await pending).choice, 'deny');
  });
});

describe('ask', () => {
  it('returns the text the user typed', async () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);

    const pending = hub.ask({ title: 'Which branch?' });
    const request = deck.last('ask');
    deck.receive('answer', { reqId: request.d.reqId, text: 'main' });

    const outcome = await pending;
    assert.equal(outcome.text, 'main');
    assert.equal(outcome.cancelled, false);
  });

  it('reports cancellation when the user dismisses it', async () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);

    const pending = hub.ask({ title: 'Which branch?' });
    deck.receive('answer', { reqId: deck.last('ask').d.reqId, cancelled: true });
    assert.equal((await pending).cancelled, true);
  });

  it('returns immediately when no deck is connected', async () => {
    const outcome = await makeHub().ask({ title: 'anyone there?' });
    assert.equal(outcome.cancelled, true);
    assert.equal(outcome.source, 'offline');
  });
});

describe('deck-driven input', () => {
  it('queues a prompt typed on the deck', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    hub.registerSession({ id: 'p1' });

    deck.receive('prompt', { text: 'run the tests', session: 'p1' });

    const messages = hub.drainInbox('p1');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].kind, 'prompt');
    assert.equal(messages[0].text, 'run the tests');
    assert.equal(hub.drainInbox('p1').length, 0, 'draining must consume the queue');
  });

  it('rejects an empty prompt', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    deck.receive('prompt', { text: '   ' });
    assert.equal(deck.last('result').d.ok, false);
  });

  it('wakes a parked waiter as soon as a prompt arrives', async () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    hub.registerSession({ id: 'p1' });

    const waiting = hub.waitForInbox('p1', 5000);
    deck.receive('prompt', { text: 'ship it', session: 'p1' });

    const messages = await waiting;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].text, 'ship it');
  });

  it('returns queued messages to a waiter without blocking', async () => {
    const hub = makeHub();
    hub.registerSession({ id: 'p1' });
    hub.session('p1').push({ kind: 'prompt', text: 'already here', at: Date.now() });
    const messages = await hub.waitForInbox('p1', 5000);
    assert.equal(messages[0].text, 'already here');
  });

  it('resolves a waiter with nothing when it times out', async () => {
    const hub = makeHub();
    hub.registerSession({ id: 'p1' });
    const messages = await hub.waitForInbox('p1', 1000);
    assert.deepEqual(messages, []);
    assert.equal(hub.session('p1').waiters.length, 0, 'the waiter must unregister itself');
  });

  it('reports a stop request exactly once', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    hub.registerSession({ id: 'p1' });

    deck.receive('cmd', { name: 'interrupt', session: 'p1' });
    assert.equal(hub.takeInterrupt('p1'), true);
    assert.equal(hub.takeInterrupt('p1'), false);
  });

  it('drops the queued interrupt marker once the stop is consumed', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    hub.registerSession({ id: 'p1' });

    deck.receive('cmd', { name: 'interrupt', session: 'p1' });
    hub.takeInterrupt('p1');
    assert.deepEqual(hub.drainInbox('p1'), []);
  });

  it('toggles hold from the deck menu', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    hub.registerSession({ id: 'p1' });

    deck.receive('cmd', { name: 'hold', session: 'p1' });
    assert.equal(hub.session('p1').hold, true);
    deck.receive('cmd', { name: 'release', session: 'p1' });
    assert.equal(hub.session('p1').hold, false);
  });

  it('switches the active session', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    hub.registerSession({ id: 'p1' });
    hub.registerSession({ id: 'p2' });

    deck.receive('cmd', { name: 'select_session', session: 'p2' });
    assert.equal(hub.activeSessionId, 'p2');
  });

  it('ignores an unknown command', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    deck.receive('cmd', { name: 'launch_missiles' });
    assert.equal(deck.last('result').d.ok, false);
  });
});

describe('notifications', () => {
  it('reports whether a deck actually saw it', () => {
    const hub = makeHub();
    assert.equal(hub.notify('p1', { text: 'done' }), false);

    const deck = new FakeDeck();
    hub.addDevice(deck);
    assert.equal(hub.notify('p1', { text: 'done', buzz: 'done' }), true);
    assert.equal(deck.last('notify').d.buzz, 'done');
  });

  it('falls back to a known buzz pattern', () => {
    const hub = makeHub();
    const deck = new FakeDeck();
    hub.addDevice(deck);
    hub.notify('p1', { text: 'x', buzz: 'airhorn' });
    assert.equal(deck.last('notify').d.buzz, 'beep');
  });
});

describe('shutdown', () => {
  it('releases parked requests instead of hanging the caller', async () => {
    const hub = makeHub({ permissionTimeoutMs: 60_000 });
    const deck = new FakeDeck();
    hub.addDevice(deck);
    const pending = hub.requestPermission({ tool: 'Bash', title: 'never answered' });

    hub.shutdown();
    const outcome = await pending;
    assert.equal(outcome.choice, 'ask');
    assert.equal(deck.closed, true);
  });
});
