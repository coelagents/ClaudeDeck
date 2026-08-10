import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';

import { OPCODE, acceptKey, encodeFrame, readFrame } from '../src/ws.js';
import { encodeMaskedFrame } from '../testkit/wsclient.js';

/** Mask a payload the way a client must, so readFrame will accept it. */
function masked(opcode, payload, fin = true) {
  const frame = encodeMaskedFrame(opcode, Buffer.from(payload));
  if (!fin) frame[0] &= 0x7f;
  return frame;
}

describe('acceptKey', () => {
  it('computes the RFC 6455 handshake response', () => {
    // The example from RFC 6455 section 1.3.
    assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });
});

describe('encodeFrame', () => {
  it('writes a short unmasked text frame', () => {
    const frame = encodeFrame(OPCODE.TEXT, Buffer.from('hi'));
    assert.equal(frame[0], 0x81);
    assert.equal(frame[1], 2, 'server frames must not set the mask bit');
    assert.equal(frame.subarray(2).toString(), 'hi');
  });

  it('uses the 16-bit length form at 126 bytes', () => {
    const frame = encodeFrame(OPCODE.TEXT, Buffer.alloc(200));
    assert.equal(frame[1], 126);
    assert.equal(frame.readUInt16BE(2), 200);
    assert.equal(frame.length, 4 + 200);
  });

  it('uses the 64-bit length form past 65535 bytes', () => {
    const frame = encodeFrame(OPCODE.BINARY, Buffer.alloc(70000));
    assert.equal(frame[1], 127);
    assert.equal(Number(frame.readBigUInt64BE(2)), 70000);
    assert.equal(frame.length, 10 + 70000);
  });
});

describe('readFrame', () => {
  it('unmasks a client text frame', () => {
    const frame = readFrame(masked(OPCODE.TEXT, 'hello'));
    assert.ok(frame);
    assert.equal(frame.opcode, OPCODE.TEXT);
    assert.equal(frame.fin, true);
    assert.equal(frame.payload.toString(), 'hello');
    assert.equal(frame.consumed, 2 + 4 + 5);
  });

  it('returns null until the whole frame has arrived', () => {
    const frame = masked(OPCODE.TEXT, 'hello world');
    for (let i = 0; i < frame.length; i++) {
      assert.equal(readFrame(frame.subarray(0, i)), null, `should not parse ${i} of ${frame.length} bytes`);
    }
    assert.ok(readFrame(frame));
  });

  it('reports how much it consumed so the next frame can be parsed', () => {
    const stream = Buffer.concat([masked(OPCODE.TEXT, 'one'), masked(OPCODE.TEXT, 'two')]);
    const first = readFrame(stream);
    assert.equal(first?.payload.toString(), 'one');
    const second = readFrame(stream.subarray(first.consumed));
    assert.equal(second?.payload.toString(), 'two');
  });

  it('handles the 16-bit length form', () => {
    const payload = 'x'.repeat(300);
    assert.equal(readFrame(masked(OPCODE.TEXT, payload))?.payload.toString(), payload);
  });

  it('rejects an unmasked client frame', () => {
    assert.throws(() => readFrame(encodeFrame(OPCODE.TEXT, Buffer.from('hi'))), /unmasked/);
  });

  it('rejects reserved bits, which mean an extension we never negotiated', () => {
    const frame = masked(OPCODE.TEXT, 'hi');
    frame[0] |= 0x40;
    assert.throws(() => readFrame(frame), /reserved bits/);
  });

  it('rejects a fragmented control frame', () => {
    assert.throws(() => readFrame(masked(OPCODE.PING, 'x', false)), /fragmented control frame/);
  });

  it('rejects an oversized control frame', () => {
    assert.throws(() => readFrame(masked(OPCODE.PING, 'x'.repeat(200))), /oversized control frame/);
  });

  it('rejects a frame that claims to be larger than the limit', () => {
    const header = Buffer.alloc(14);
    header[0] = 0x82;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(1 << 30), 2);
    assert.throws(() => readFrame(header), /too large/);
  });

  it('marks a non-final frame as such', () => {
    const frame = readFrame(masked(OPCODE.TEXT, 'part', false));
    assert.equal(frame?.fin, false);
  });

  it('unmasks correctly across the whole 4-byte key', () => {
    const payload = crypto.randomBytes(37);
    const frame = readFrame(encodeMaskedFrame(OPCODE.BINARY, payload));
    assert.deepEqual(frame?.payload, payload);
  });
});
