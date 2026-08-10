/**
 * A small RFC 6455 WebSocket server, just enough for ClaudeDeck.
 *
 * ClaudeDeck ships with no npm dependencies so that `claudedeck` runs from a
 * bare checkout on any Node >= 18. The device only ever speaks short JSON text
 * frames, so this implementation covers text/binary frames, fragmentation,
 * close/ping/pong and nothing else (no extensions, no permessage-deflate).
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

/** Refuse anything larger; the device never sends more than a few KB. */
const MAX_MESSAGE_BYTES = 1 << 20;

/** @param {string} key */
export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/**
 * One connected peer. Emits `message` (string), `close` (code, reason),
 * `error` (Error) and `pong`.
 */
export class WebSocketConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{remoteAddress?: string}} [meta]
   */
  constructor(socket, meta = {}) {
    super();
    this.socket = socket;
    this.remoteAddress = meta.remoteAddress ?? socket.remoteAddress ?? 'unknown';
    this.closed = false;
    this.lastPongAt = Date.now();

    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._fragmentBytes = 0;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => {
      if (!this.closed) this.emit('error', err);
      this._finish(1006, 'socket error');
    });
    socket.on('close', () => this._finish(1006, 'socket closed'));
  }

  /** @param {Buffer} chunk */
  _onData(chunk) {
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);
    try {
      this._drain();
    } catch (err) {
      this.emit('error', /** @type {Error} */ (err));
      this.close(1002, 'protocol error');
    }
  }

  _drain() {
    for (;;) {
      const frame = readFrame(this._buffer);
      if (!frame) return;
      this._buffer = this._buffer.subarray(frame.consumed);
      this._handleFrame(frame);
    }
  }

  /** @param {ReturnType<typeof readFrame> & {}} frame */
  _handleFrame(frame) {
    switch (frame.opcode) {
      case OPCODE.PING:
        this._sendFrame(OPCODE.PONG, frame.payload);
        return;
      case OPCODE.PONG:
        this.lastPongAt = Date.now();
        this.emit('pong');
        return;
      case OPCODE.CLOSE: {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005;
        const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
        this.close(code === 1005 ? 1000 : code, reason);
        return;
      }
      case OPCODE.CONTINUATION: {
        if (this._fragmentOpcode === 0) throw new Error('continuation without an open message');
        this._pushFragment(frame.payload);
        if (frame.fin) this._completeMessage();
        return;
      }
      case OPCODE.TEXT:
      case OPCODE.BINARY: {
        if (this._fragmentOpcode !== 0) throw new Error('new message before previous one finished');
        if (frame.fin) {
          this._emitMessage(frame.opcode, frame.payload);
        } else {
          this._fragmentOpcode = frame.opcode;
          this._pushFragment(frame.payload);
        }
        return;
      }
      default:
        throw new Error(`unsupported opcode 0x${frame.opcode.toString(16)}`);
    }
  }

  /** @param {Buffer} payload */
  _pushFragment(payload) {
    this._fragmentBytes = (this._fragmentBytes ?? 0) + payload.length;
    if (this._fragmentBytes > MAX_MESSAGE_BYTES) throw new Error('message too large');
    this._fragments.push(payload);
  }

  _completeMessage() {
    const opcode = this._fragmentOpcode;
    const payload = Buffer.concat(this._fragments);
    this._fragments = [];
    this._fragmentBytes = 0;
    this._fragmentOpcode = 0;
    this._emitMessage(opcode, payload);
  }

  /** @param {number} opcode @param {Buffer} payload */
  _emitMessage(opcode, payload) {
    if (opcode === OPCODE.TEXT) this.emit('message', payload.toString('utf8'));
    else this.emit('binary', payload);
  }

  /** @param {string} data */
  send(data) {
    if (this.closed) return false;
    return this._sendFrame(OPCODE.TEXT, Buffer.from(data, 'utf8'));
  }

  ping() {
    if (this.closed) return false;
    return this._sendFrame(OPCODE.PING, Buffer.alloc(0));
  }

  /** @param {number} opcode @param {Buffer} payload */
  _sendFrame(opcode, payload) {
    if (this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  /** @param {number} [code] @param {string} [reason] */
  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._sendFrame(OPCODE.CLOSE, payload);
    this._finish(code, reason);
    this.socket.end();
  }

  /** @param {number} code @param {string} reason */
  _finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }
}

/**
 * Encode a server->client frame. Server frames are never masked.
 * @param {number} opcode
 * @param {Buffer} payload
 */
export function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

/**
 * Try to read one frame from the head of `buffer`.
 * @param {Buffer} buffer
 * @returns {{fin: boolean, opcode: number, payload: Buffer, consumed: number} | null}
 */
export function readFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  const fin = (first & 0x80) !== 0;
  if ((first & 0x70) !== 0) throw new Error('reserved bits set (no extensions negotiated)');
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < offset + 2) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null;
    const big = buffer.readBigUInt64BE(offset);
    if (big > BigInt(MAX_MESSAGE_BYTES)) throw new Error('frame too large');
    length = Number(big);
    offset += 8;
  }

  if (opcode >= 0x8) {
    // Control frames must be short and unfragmented.
    if (!fin) throw new Error('fragmented control frame');
    if (length > 125) throw new Error('oversized control frame');
  }
  if (length > MAX_MESSAGE_BYTES) throw new Error('frame too large');

  // Every client->server frame must be masked.
  if (!masked) throw new Error('unmasked frame from client');
  if (buffer.length < offset + 4) return null;
  const mask = buffer.subarray(offset, offset + 4);
  offset += 4;

  if (buffer.length < offset + length) return null;
  const payload = Buffer.allocUnsafe(length);
  buffer.copy(payload, 0, offset, offset + length);
  for (let i = 0; i < length; i++) payload[i] ^= mask[i & 3];

  return { fin, opcode, payload, consumed: offset + length };
}

/**
 * Attach a WebSocket endpoint to an existing `http.Server`.
 *
 * @param {import('node:http').Server} server
 * @param {{path: string, onConnection: (conn: WebSocketConnection, req: import('node:http').IncomingMessage) => void,
 *          verify?: (req: import('node:http').IncomingMessage) => {ok: true} | {ok: false, status: number, message: string},
 *          heartbeatMs?: number, timeoutMs?: number}} options
 */
export function attachWebSocketServer(server, options) {
  const heartbeatMs = options.heartbeatMs ?? 20_000;
  const timeoutMs = options.timeoutMs ?? 60_000;
  /** @type {Set<WebSocketConnection>} */
  const connections = new Set();

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== options.path) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
    if (upgrade !== 'websocket' || typeof key !== 'string') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const verdict = options.verify ? options.verify(req) : { ok: /** @type {true} */ (true) };
    if (!verdict.ok) {
      socket.write(
        `HTTP/1.1 ${verdict.status} ${verdict.message}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
      return;
    }

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
    );
    socket.setNoDelay(true);

    const conn = new WebSocketConnection(socket, { remoteAddress: req.socket.remoteAddress });
    connections.add(conn);
    conn.on('close', () => connections.delete(conn));
    // Errors are reported to the owner via the `error` event; without a
    // listener of our own an emitted error would take down the process.
    conn.on('error', () => {});
    options.onConnection(conn, req);
  });

  const timer = setInterval(() => {
    const now = Date.now();
    for (const conn of connections) {
      if (now - conn.lastPongAt > timeoutMs) {
        conn.close(1001, 'heartbeat timeout');
        continue;
      }
      conn.ping();
    }
  }, heartbeatMs);
  timer.unref?.();

  return {
    connections,
    stop() {
      clearInterval(timer);
      for (const conn of connections) conn.close(1001, 'server shutting down');
    },
  };
}
