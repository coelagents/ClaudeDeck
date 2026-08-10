/**
 * A tiny WebSocket client used by the integration tests. It mirrors what the
 * firmware does on the wire: HTTP upgrade, masked client frames, JSON text
 * payloads.
 */

import crypto from 'node:crypto';
import net from 'node:net';
import { EventEmitter } from 'node:events';

import { OPCODE, readFrame } from '../src/ws.js';
import { decode, encode } from '../src/protocol.js';

/** Encode a client->server frame, which must be masked. */
export function encodeMaskedFrame(opcode, payload) {
  const mask = crypto.randomBytes(4);
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

/**
 * Connect to a ClaudeDeck hub. Emits `frame` with the decoded envelope.
 * @param {{port: number, path?: string, host?: string}} options
 * @returns {Promise<TestClient>}
 */
export function connect(options) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(options.port, options.host ?? '127.0.0.1', () => {
      socket.write(
        `GET ${options.path ?? '/deck'} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${options.port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });

    let handshake = Buffer.alloc(0);
    const onHandshake = (chunk) => {
      handshake = Buffer.concat([handshake, chunk]);
      const end = handshake.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = handshake.subarray(0, end).toString('utf8');
      socket.removeListener('data', onHandshake);
      if (!/^HTTP\/1\.1 101/.test(head)) {
        socket.destroy();
        reject(new Error(`upgrade refused: ${head.split('\r\n')[0]}`));
        return;
      }
      const client = new TestClient(socket);
      client.feed(handshake.subarray(end + 4));
      resolve(client);
    };

    socket.on('data', onHandshake);
    socket.on('error', reject);
  });
}

export class TestClient extends EventEmitter {
  /** @param {net.Socket} socket */
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    /** @type {{t: string, d: Record<string, any>}[]} */
    this.received = [];
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('error', () => {});
  }

  /** @param {Buffer} chunk */
  feed(chunk) {
    if (chunk.length === 0) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = readFrameUnmasked(this.buffer);
      if (!frame) return;
      this.buffer = this.buffer.subarray(frame.consumed);
      if (frame.opcode === OPCODE.PING) {
        this.socket.write(encodeMaskedFrame(OPCODE.PONG, frame.payload));
        continue;
      }
      if (frame.opcode === OPCODE.CLOSE) {
        this.emit('closed');
        continue;
      }
      if (frame.opcode !== OPCODE.TEXT) continue;
      const result = decode(frame.payload.toString('utf8'));
      if (!result.ok) throw new Error(`server sent an invalid frame: ${result.error}`);
      this.received.push({ t: result.msg.t, d: result.msg.d });
      this.emit('frame', result.msg);
    }
  }

  /** @param {string} type @param {Record<string, unknown>} [data] */
  send(type, data = {}) {
    this.socket.write(encodeMaskedFrame(OPCODE.TEXT, Buffer.from(encode(type, data), 'utf8')));
  }

  /**
   * Resolve with the next frame of the given type (or any type if omitted).
   * @param {string} [type]
   * @param {number} [timeoutMs]
   */
  next(type, timeoutMs = 4000) {
    const already = type ? this.received.find((m) => m.t === type) : this.received[0];
    if (already) return Promise.resolve(already);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('frame', onFrame);
        reject(new Error(`timed out waiting for '${type ?? 'any'}' frame`));
      }, timeoutMs);
      const onFrame = (msg) => {
        if (type && msg.t !== type) return;
        clearTimeout(timer);
        this.off('frame', onFrame);
        resolve(msg);
      };
      this.on('frame', onFrame);
    });
  }

  /** @param {string} type */
  all(type) {
    return this.received.filter((m) => m.t === type);
  }

  close() {
    this.socket.destroy();
  }
}

/** Server->client frames are unmasked, so reuse readFrame with the check relaxed. */
function readFrameUnmasked(buffer) {
  if (buffer.length < 2) return null;
  // readFrame() rejects unmasked frames because it is the server side; for the
  // client side, flip the mask bit on a copy of the header so it can be reused.
  const masked = (buffer[1] & 0x80) !== 0;
  if (masked) return readFrame(buffer);

  const length = buffer[1] & 0x7f;
  let headerLength = 2;
  if (length === 126) headerLength = 4;
  else if (length === 127) headerLength = 10;
  if (buffer.length < headerLength) return null;

  const payloadLength =
    length < 126
      ? length
      : length === 126
        ? buffer.readUInt16BE(2)
        : Number(buffer.readBigUInt64BE(2));
  if (buffer.length < headerLength + payloadLength) return null;

  return {
    fin: (buffer[0] & 0x80) !== 0,
    opcode: buffer[0] & 0x0f,
    payload: buffer.subarray(headerLength, headerLength + payloadLength),
    consumed: headerLength + payloadLength,
  };
}
