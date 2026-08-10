/**
 * The ClaudeDeck hub.
 *
 * It sits between one or more Claude Code sessions (which reach it over the
 * local HTTP RPC endpoint, from the MCP server and from hooks) and one or more
 * T-Deck devices (which reach it over WebSocket).
 *
 * The hub owns three interesting pieces of state:
 *   - sessions: what each Claude Code session is doing right now
 *   - pending:  requests parked waiting for a human to press a button
 *   - inbox:    prompts/commands the deck has issued that Claude has not
 *               collected yet, which is how the deck steers a running session
 */

import { EventEmitter } from 'node:events';

import {
  BUZZ,
  COMMANDS,
  STATUSES,
  STREAMS,
  clampText,
  decode,
  encode,
  newId,
  oneOf,
  toDeckAscii,
} from './protocol.js';

/** How many terminal lines to keep per session for replay to a late device. */
const SCROLLBACK_LINES = 200;

/** @typedef {'allow' | 'allow_always' | 'deny' | 'ask'} Choice */

export class Hub extends EventEmitter {
  /** @param {import('./config.js').Config} config */
  constructor(config) {
    super();
    this.config = config;
    this.startedAt = Date.now();

    /** @type {Map<string, import('./ws.js').WebSocketConnection & {deckId?: string}>} */
    this.devices = new Map();
    /** @type {Map<string, any>} */
    this.deviceInfo = new Map();

    /** @type {Map<string, Session>} */
    this.sessions = new Map();
    /** @type {string | null} */
    this.activeSessionId = null;

    /** @type {Map<string, Pending>} */
    this.pending = new Map();
  }

  // ---------------------------------------------------------------- sessions

  /**
   * Register (or refresh) a Claude Code session.
   * @param {{id?: string, cwd?: string, title?: string, model?: string, transcript?: string}} info
   */
  registerSession(info = {}) {
    const id = info.id || newId('s');
    let session = this.sessions.get(id);
    if (!session) {
      session = new Session(id);
      this.sessions.set(id, session);
      this.emit('session:new', session);
    }
    if (info.cwd) session.cwd = info.cwd;
    if (info.title) session.title = info.title;
    if (info.model) session.model = info.model;
    if (info.transcript) session.transcript = info.transcript;
    session.lastSeen = Date.now();
    if (!this.activeSessionId || !this.sessions.has(this.activeSessionId)) {
      this.activeSessionId = id;
    }
    this.pushState();
    return session;
  }

  /** @param {string | undefined | null} id */
  session(id) {
    if (id && this.sessions.has(id)) {
      const s = /** @type {Session} */ (this.sessions.get(id));
      s.lastSeen = Date.now();
      return s;
    }
    if (id) return this.registerSession({ id });
    if (this.activeSessionId && this.sessions.has(this.activeSessionId)) {
      return /** @type {Session} */ (this.sessions.get(this.activeSessionId));
    }
    return this.registerSession({});
  }

  /** The session the deck's buttons and typing currently act on. */
  activeSession() {
    if (this.activeSessionId && this.sessions.has(this.activeSessionId)) {
      return /** @type {Session} */ (this.sessions.get(this.activeSessionId));
    }
    const first = this.sessions.values().next();
    return first.done ? null : first.value;
  }

  /** @param {string | undefined} id @param {Partial<Session>} patch */
  updateSession(id, patch) {
    const session = this.session(id);
    if (patch.status !== undefined) session.status = oneOf(patch.status, STATUSES, session.status);
    if (patch.title !== undefined) session.title = clampText(String(patch.title), 120);
    if (patch.model !== undefined) session.model = clampText(String(patch.model), 40);
    if (patch.cwd !== undefined) session.cwd = String(patch.cwd);
    if (patch.detail !== undefined) session.detail = clampText(String(patch.detail), 160);
    session.updatedAt = Date.now();
    this.pushState();
    return session;
  }

  /**
   * Drop sessions that have gone quiet, so a long-lived hub does not accumulate
   * entries for Claude Code windows that were closed hours ago.
   * @param {number} maxAgeMs
   */
  reapSessions(maxAgeMs = 6 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [id, session] of this.sessions) {
      if (session.lastSeen < cutoff && this.sessions.size > 1) {
        this.sessions.delete(id);
        if (this.activeSessionId === id) this.activeSessionId = null;
      }
    }
  }

  // ----------------------------------------------------------------- devices

  /**
   * @param {import('./ws.js').WebSocketConnection} conn
   */
  addDevice(conn) {
    const deckId = newId('d');
    this.devices.set(deckId, Object.assign(conn, { deckId }));
    this.deviceInfo.set(deckId, { id: deckId, address: conn.remoteAddress, connectedAt: Date.now() });

    conn.on('message', (raw) => this.handleDeviceMessage(deckId, raw));
    conn.on('close', () => {
      this.devices.delete(deckId);
      this.deviceInfo.delete(deckId);
      this.emit('device:close', deckId);
    });
    this.emit('device:open', deckId);
    return deckId;
  }

  get deviceCount() {
    return this.devices.size;
  }

  /** @param {string} type @param {Record<string, unknown>} [data] */
  broadcast(type, data = {}) {
    const frame = encode(type, data);
    for (const conn of this.devices.values()) conn.send(frame);
    return this.devices.size;
  }

  /** @param {string} deckId @param {string} type @param {Record<string, unknown>} [data] */
  sendTo(deckId, type, data = {}) {
    const conn = this.devices.get(deckId);
    if (!conn) return false;
    return conn.send(encode(type, data));
  }

  // --------------------------------------------------------- device -> hub

  /** @param {string} deckId @param {string} raw */
  handleDeviceMessage(deckId, raw) {
    const result = /** @type {any} */ (decode(raw));
    if (!result.ok) {
      this.sendTo(deckId, 'result', { ok: false, text: result.error });
      return;
    }
    const { t, id, d } = result.msg;
    const info = this.deviceInfo.get(deckId) ?? {};

    switch (t) {
      case 'hello': {
        info.name = clampText(String(d.name ?? 'T-Deck'), 32);
        info.fw = clampText(String(d.fw ?? '?'), 32);
        info.dev = clampText(String(d.dev ?? 't-deck-plus'), 32);
        this.deviceInfo.set(deckId, info);
        this.sendTo(deckId, 'welcome', this.welcomePayload());
        this.replayScrollback(deckId);
        this.resendPending(deckId);
        this.emit('device:hello', deckId, info);
        break;
      }
      case 'ping':
        this.sendTo(deckId, 'pong', {});
        break;
      case 'pong':
        break;
      case 'decision':
        this.resolvePending(String(d.reqId ?? ''), {
          kind: 'permission',
          choice: oneOf(d.choice, ['allow', 'allow_always', 'deny'], 'deny'),
          reason: clampText(String(d.reason ?? ''), 200),
          source: 'deck',
        });
        break;
      case 'answer':
        this.resolvePending(String(d.reqId ?? ''), {
          kind: 'answer',
          text: typeof d.text === 'string' ? d.text : '',
          cancelled: Boolean(d.cancelled),
          source: 'deck',
        });
        break;
      case 'prompt': {
        const text = typeof d.text === 'string' ? d.text.trim() : '';
        if (!text) {
          this.sendTo(deckId, 'result', { ok: false, text: 'empty prompt', ref: id });
          break;
        }
        const session = this.session(typeof d.session === 'string' ? d.session : undefined);
        session.push({ kind: 'prompt', text, at: Date.now() });
        this.log(session.id, 'user', text);
        this.sendTo(deckId, 'result', { ok: true, text: 'queued', ref: id });
        // Refresh the queued counter in the deck's status bar.
        this.pushState();
        this.emit('deck:prompt', session.id, text);
        break;
      }
      case 'cmd':
        this.handleDeviceCommand(deckId, id, d);
        break;
      default:
        this.sendTo(deckId, 'result', { ok: false, text: `unknown message '${t}'`, ref: id });
    }
  }

  /** @param {string} deckId @param {string} msgId @param {Record<string, any>} d */
  handleDeviceCommand(deckId, msgId, d) {
    const name = oneOf(d.name, COMMANDS, '');
    if (!name) {
      this.sendTo(deckId, 'result', { ok: false, text: `unknown command`, ref: msgId });
      return;
    }
    const session = this.session(typeof d.session === 'string' ? d.session : undefined);

    switch (name) {
      case 'interrupt':
        session.interruptRequested = true;
        session.push({ kind: 'interrupt', text: 'stop requested from ClaudeDeck', at: Date.now() });
        this.log(session.id, 'system', '** STOP requested from ClaudeDeck **');
        this.emit('deck:interrupt', session.id);
        break;
      case 'clear':
        session.scrollback.length = 0;
        this.broadcast('clear', {});
        break;
      case 'hold':
        session.hold = true;
        this.log(session.id, 'system', 'hold: session will wait for ClaudeDeck after each turn');
        break;
      case 'release':
        session.hold = false;
        session.push({ kind: 'release', text: '', at: Date.now() });
        this.log(session.id, 'system', 'hold released');
        break;
      case 'select_session': {
        const target = String(d.session ?? '');
        if (this.sessions.has(target)) {
          this.activeSessionId = target;
          this.replayScrollback(deckId);
        }
        break;
      }
      case 'refresh':
        this.sendTo(deckId, 'welcome', this.welcomePayload());
        this.replayScrollback(deckId);
        this.resendPending(deckId);
        break;
    }
    this.pushState();
    this.sendTo(deckId, 'result', { ok: true, text: name, ref: msgId });
  }

  welcomePayload() {
    const active = this.activeSession();
    return {
      server: 'claudedeck',
      ver: 1,
      host: process.env.HOSTNAME ?? 'localhost',
      session: active?.id ?? '',
      sessions: [...this.sessions.values()].map((s) => s.summary()),
      hold: active?.hold ?? false,
      uptime: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }

  /** @param {string} deckId */
  replayScrollback(deckId) {
    const session = this.activeSession();
    if (!session) return;
    this.sendTo(deckId, 'clear', {});
    for (const line of session.scrollback) {
      this.sendTo(deckId, 'log', { stream: line.stream, text: line.text, replay: true });
    }
    this.sendTo(deckId, 'state', this.statePayload());
  }

  /** A device that reconnects mid-prompt should still see the prompt. */
  /** @param {string} deckId */
  resendPending(deckId) {
    for (const pending of this.pending.values()) {
      const remaining = pending.deadline - Date.now();
      if (remaining <= 0) continue;
      this.sendTo(deckId, pending.kind === 'permission' ? 'permission' : 'ask', {
        ...pending.payload,
        timeoutMs: remaining,
        resent: true,
      });
    }
  }

  // --------------------------------------------------------- hub -> device

  statePayload() {
    const session = this.activeSession();
    return {
      status: session?.status ?? 'offline',
      session: session?.id ?? '',
      title: session?.title ?? '',
      model: session?.model ?? '',
      cwd: session?.cwd ?? '',
      detail: session?.detail ?? '',
      hold: session?.hold ?? false,
      queued: session?.inbox.length ?? 0,
      sessions: this.sessions.size,
      pending: this.pending.size,
    };
  }

  pushState() {
    if (this.devices.size === 0) return;
    this.broadcast('state', this.statePayload());
  }

  /**
   * Append a line to the terminal on every connected deck.
   * @param {string | undefined} sessionId
   * @param {string} stream
   * @param {string} text
   */
  log(sessionId, stream, text) {
    const session = this.session(sessionId);
    // Bounded so one chatty tool cannot exceed the device's frame buffer.
    const clean = clampText(text, 2000);
    if (!clean) return session;
    const line = { stream: oneOf(stream, STREAMS, 'system'), text: clean };
    session.scrollback.push(line);
    if (session.scrollback.length > SCROLLBACK_LINES) {
      session.scrollback.splice(0, session.scrollback.length - SCROLLBACK_LINES);
    }
    if (session.id === this.activeSessionId) this.broadcast('log', line);
    return session;
  }

  /**
   * @param {string | undefined} sessionId
   * @param {{level?: string, text: string, buzz?: string}} payload
   */
  notify(sessionId, payload) {
    const session = this.session(sessionId);
    const data = {
      level: oneOf(payload.level, ['info', 'warn', 'error', 'done'], 'info'),
      text: clampText(payload.text, 200),
      buzz: oneOf(payload.buzz, BUZZ, 'beep'),
    };
    this.broadcast('notify', data);
    this.log(session.id, data.level === 'error' ? 'error' : 'system', data.text);
    return this.deviceCount > 0;
  }

  // ------------------------------------------------------ pending requests

  /**
   * Ask the deck to approve something. Resolves with the human's choice, or
   * with the configured fallback if no deck is connected / nobody answers.
   *
   * @param {{sessionId?: string, tool: string, title: string, detail?: string,
   *          risk?: string, ruleKey?: string, options?: {id: string, label: string, key: string}[],
   *          timeoutMs?: number, buzz?: string}} req
   * @returns {Promise<{choice: Choice, reason: string, source: 'deck' | 'auto' | 'offline' | 'timeout'}>}
   */
  requestPermission(req) {
    const session = this.session(req.sessionId);
    const ruleKey = req.ruleKey || req.tool;

    if (session.autoAllow.has(ruleKey)) {
      return Promise.resolve({
        choice: /** @type {Choice} */ ('allow'),
        reason: `allowed for this session on ClaudeDeck (${ruleKey})`,
        source: /** @type {const} */ ('auto'),
      });
    }
    if (this.deviceCount === 0) {
      const choice = /** @type {Choice} */ (
        oneOf(this.config.offlinePolicy, ['ask', 'allow', 'deny'], 'ask')
      );
      return Promise.resolve({
        choice,
        reason: 'no ClaudeDeck connected',
        source: /** @type {const} */ ('offline'),
      });
    }

    const reqId = newId('p');
    const timeoutMs = clampTimeout(req.timeoutMs ?? this.config.permissionTimeoutMs);
    const payload = {
      reqId,
      tool: clampText(req.tool, 40),
      title: clampText(req.title, 120),
      detail: clampText(req.detail ?? '', 1200),
      risk: oneOf(req.risk, ['low', 'medium', 'high'], 'medium'),
      session: session.id,
      options: req.options ?? [
        { id: 'allow', label: 'Allow once', key: 'y' },
        { id: 'allow_always', label: 'Allow session', key: 'a' },
        { id: 'deny', label: 'Deny', key: 'n' },
      ],
      timeoutMs,
      buzz: oneOf(req.buzz, BUZZ, 'alert'),
    };

    session.status = 'waiting';
    this.pushState();
    this.broadcast('permission', payload);
    this.log(session.id, 'system', `permission: ${payload.title}`);

    return this.park(reqId, 'permission', payload, timeoutMs, () => ({
      choice: /** @type {Choice} */ (oneOf(this.config.timeoutPolicy, ['ask', 'allow', 'deny'], 'ask')),
      reason: 'ClaudeDeck did not answer in time',
      source: /** @type {const} */ ('timeout'),
    })).then((outcome) => {
      if (outcome.kind === 'permission' && outcome.choice === 'allow_always') {
        session.autoAllow.add(ruleKey);
      }
      session.status = 'thinking';
      this.pushState();
      return {
        choice: /** @type {Choice} */ (outcome.choice ?? 'ask'),
        reason: outcome.reason ?? '',
        source: outcome.source ?? 'deck',
      };
    });
  }

  /**
   * Ask the human a free-text question on the deck.
   * @param {{sessionId?: string, title: string, placeholder?: string, timeoutMs?: number, buzz?: string}} req
   * @returns {Promise<{text: string, cancelled: boolean, source: string}>}
   */
  ask(req) {
    const session = this.session(req.sessionId);
    if (this.deviceCount === 0) {
      return Promise.resolve({ text: '', cancelled: true, source: 'offline' });
    }
    const reqId = newId('q');
    const timeoutMs = clampTimeout(req.timeoutMs ?? this.config.askTimeoutMs, 15 * 60_000);
    const payload = {
      reqId,
      title: clampText(req.title, 200),
      placeholder: clampText(req.placeholder ?? '', 40),
      session: session.id,
      timeoutMs,
      buzz: oneOf(req.buzz, BUZZ, 'chirp'),
    };

    session.status = 'waiting';
    this.pushState();
    this.broadcast('ask', payload);

    return this.park(reqId, 'ask', payload, timeoutMs, () => ({
      text: '',
      cancelled: true,
      source: /** @type {const} */ ('timeout'),
    })).then((outcome) => {
      session.status = 'thinking';
      this.pushState();
      return {
        text: outcome.text ?? '',
        cancelled: Boolean(outcome.cancelled),
        source: outcome.source ?? 'deck',
      };
    });
  }

  /**
   * Park a request until the deck answers or the deadline passes.
   * @param {string} reqId
   * @param {'permission' | 'ask'} kind
   * @param {Record<string, any>} payload
   * @param {number} timeoutMs
   * @param {() => any} onTimeout
   * @returns {Promise<any>}
   */
  park(reqId, kind, payload, timeoutMs, onTimeout) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        this.broadcast('cancel', { reqId, reason: 'timeout' });
        resolve(onTimeout());
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(reqId, {
        kind,
        payload,
        deadline: Date.now() + timeoutMs,
        resolve,
        timer,
      });
    });
  }

  /** @param {string} reqId @param {any} outcome */
  resolvePending(reqId, outcome) {
    const pending = this.pending.get(reqId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(reqId);
    pending.resolve(outcome);
    return true;
  }

  // ------------------------------------------------------------- deck inbox

  /**
   * Take everything the deck has queued for this session.
   * @param {string | undefined} sessionId
   */
  drainInbox(sessionId) {
    const session = this.session(sessionId);
    const items = session.inbox.splice(0, session.inbox.length);
    this.pushState();
    return items;
  }

  /**
   * Block until the deck sends something (or the deadline passes).
   * @param {string | undefined} sessionId
   * @param {number} timeoutMs
   * @returns {Promise<InboxItem[]>}
   */
  waitForInbox(sessionId, timeoutMs) {
    const session = this.session(sessionId);
    if (session.inbox.length > 0) return Promise.resolve(this.drainInbox(session.id));
    return new Promise((resolve) => {
      const finish = (/** @type {InboxItem[]} */ items) => {
        clearTimeout(timer);
        const idx = session.waiters.indexOf(finish);
        if (idx >= 0) session.waiters.splice(idx, 1);
        resolve(items);
      };
      const timer = setTimeout(() => finish([]), clampTimeout(timeoutMs, 30 * 60_000));
      timer.unref?.();
      session.waiters.push(finish);
    });
  }

  /**
   * True exactly once per stop request: the caller is expected to act on it.
   * @param {string | undefined} sessionId
   */
  takeInterrupt(sessionId) {
    const session = this.session(sessionId);
    const wanted = session.interruptRequested;
    session.interruptRequested = false;
    if (wanted) {
      session.inbox = session.inbox.filter((item) => item.kind !== 'interrupt');
      this.pushState();
    }
    return wanted;
  }

  status() {
    return {
      ok: true,
      uptime: Math.round((Date.now() - this.startedAt) / 1000),
      devices: [...this.deviceInfo.values()],
      deviceCount: this.deviceCount,
      sessions: [...this.sessions.values()].map((s) => s.summary()),
      activeSession: this.activeSessionId,
      pending: [...this.pending.values()].map((p) => ({
        kind: p.kind,
        title: p.payload.title,
        expiresIn: Math.max(0, p.deadline - Date.now()),
      })),
    };
  }

  shutdown() {
    for (const [reqId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ kind: pending.kind, choice: 'ask', cancelled: true, source: 'shutdown' });
      this.pending.delete(reqId);
    }
    for (const conn of this.devices.values()) conn.close(1001, 'hub shutting down');
  }
}

/** @typedef {{kind: string, text: string, at: number}} InboxItem */
/** @typedef {{kind: 'permission' | 'ask', payload: Record<string, any>, deadline: number, resolve: (v: any) => void, timer: NodeJS.Timeout}} Pending */

export class Session {
  /** @param {string} id */
  constructor(id) {
    this.id = id;
    this.cwd = process.cwd();
    this.title = '';
    this.model = '';
    this.detail = '';
    this.status = 'idle';
    this.transcript = '';
    this.createdAt = Date.now();
    this.updatedAt = Date.now();
    this.lastSeen = Date.now();
    this.hold = false;
    this.interruptRequested = false;
    /** @type {Set<string>} */
    this.autoAllow = new Set();
    /** @type {InboxItem[]} */
    this.inbox = [];
    /** @type {((items: InboxItem[]) => void)[]} */
    this.waiters = [];
    /** @type {{stream: string, text: string}[]} */
    this.scrollback = [];
  }

  /**
   * Queue something from the deck, handing it straight to a waiter if one is
   * parked, so `deck_wait_for_message` and the Stop hook wake immediately.
   * @param {InboxItem} item
   */
  push(item) {
    this.inbox.push(item);
    const waiter = this.waiters.shift();
    if (waiter) waiter(this.inbox.splice(0, this.inbox.length));
  }

  summary() {
    return {
      id: this.id,
      title: this.title || shortenPath(this.cwd),
      cwd: this.cwd,
      model: this.model,
      status: this.status,
      hold: this.hold,
      queued: this.inbox.length,
      age: Math.round((Date.now() - this.createdAt) / 1000),
    };
  }
}

/** @param {string} p */
export function shortenPath(p) {
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return toDeckAscii(parts.slice(-2).join('/')) || '/';
}

/** @param {number} ms @param {number} [max] */
function clampTimeout(ms, max = 10 * 60_000) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return max;
  return Math.min(Math.max(1000, Math.round(n)), max);
}
