#include "wsclient.h"

#include <Arduino.h>
#include <esp_random.h>
#include <string.h>

#include "config.h"

namespace {

constexpr uint8_t OP_CONTINUATION = 0x0;
constexpr uint8_t OP_TEXT = 0x1;
constexpr uint8_t OP_BINARY = 0x2;
constexpr uint8_t OP_CLOSE = 0x8;
constexpr uint8_t OP_PING = 0x9;
constexpr uint8_t OP_PONG = 0xa;

constexpr uint32_t kHandshakeTimeoutMs = 5000;
constexpr uint32_t kIdleTimeoutMs = 45000;
constexpr uint32_t kPingIntervalMs = 15000;

const char kBase64Alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64-encode exactly 16 bytes into a 24-character NUL-terminated string. */
void base64Encode16(const uint8_t *input, char *output) {
  size_t out = 0;
  for (size_t i = 0; i < 15; i += 3) {
    const uint32_t triple = ((uint32_t)input[i] << 16) | ((uint32_t)input[i + 1] << 8) | input[i + 2];
    output[out++] = kBase64Alphabet[(triple >> 18) & 0x3f];
    output[out++] = kBase64Alphabet[(triple >> 12) & 0x3f];
    output[out++] = kBase64Alphabet[(triple >> 6) & 0x3f];
    output[out++] = kBase64Alphabet[triple & 0x3f];
  }
  // One byte left over: two significant characters plus a pad.
  const uint32_t last = (uint32_t)input[15] << 16;
  output[out++] = kBase64Alphabet[(last >> 18) & 0x3f];
  output[out++] = kBase64Alphabet[(last >> 12) & 0x3f];
  output[out++] = '=';
  output[out++] = '=';
  output[out] = '\0';
}

}  // namespace

WsClient::WsClient()
    : _state(DISCONNECTED),
      _rx(nullptr),
      _rxLength(0),
      _message(nullptr),
      _messageLength(0),
      _messageOpcode(0),
      _lastTrafficAt(0),
      _lastPingAt(0),
      _lastError(""),
      _handler(nullptr),
      _handlerContext(nullptr) {}

WsClient::~WsClient() {
  free(_rx);
  free(_message);
}

bool WsClient::begin() {
  if (_rx && _message) return true;
  // PSRAM first: these buffers are large and never touched from an ISR.
  _rx = (uint8_t *)ps_malloc(WS_RX_CAPACITY);
  if (!_rx) _rx = (uint8_t *)malloc(WS_RX_CAPACITY);
  _message = (uint8_t *)ps_malloc(WS_RX_CAPACITY);
  if (!_message) _message = (uint8_t *)malloc(WS_RX_CAPACITY);
  if (!_rx || !_message) {
    _lastError = "out of memory";
    return false;
  }
  return true;
}

bool WsClient::connectTo(const char *host, uint16_t port, const char *path, const char *token) {
  if (!begin()) return false;
  disconnect();

  _state = CONNECTING;
  _rxLength = 0;
  _messageLength = 0;
  _messageOpcode = 0;

  if (!_socket.connect(host, port, kHandshakeTimeoutMs)) {
    fail("connect refused");
    return false;
  }
  _socket.setNoDelay(true);

  if (!performHandshake(host, port, path, token)) {
    _socket.stop();
    _state = DISCONNECTED;
    return false;
  }

  _state = CONNECTED;
  _lastError = "";
  _lastTrafficAt = millis();
  _lastPingAt = millis();
  return true;
}

bool WsClient::performHandshake(const char *host, uint16_t port, const char *path,
                                const char *token) {
  uint8_t nonce[16];
  esp_fill_random(nonce, sizeof(nonce));
  char key[25];
  base64Encode16(nonce, key);

  String request = "GET ";
  request += path;
  if (token && *token) {
    request += "?token=";
    request += token;
  }
  request += " HTTP/1.1\r\nHost: ";
  request += host;
  request += ':';
  request += String(port);
  request += "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ";
  request += key;
  request += "\r\nSec-WebSocket-Version: 13\r\nUser-Agent: ClaudeDeck/" CLAUDEDECK_VERSION
             "\r\n\r\n";

  if (_socket.print(request) != (int)request.length()) {
    fail("handshake write failed");
    return false;
  }

  // Read the status line and headers, bounded in both time and size.
  String statusLine;
  bool sawUpgrade = false;
  const uint32_t deadline = millis() + kHandshakeTimeoutMs;
  for (int line = 0; line < 32; line++) {
    while (!_socket.available()) {
      if ((int32_t)(millis() - deadline) >= 0) {
        fail("handshake timed out");
        return false;
      }
      if (!_socket.connected()) {
        fail("closed during handshake");
        return false;
      }
      delay(2);
    }
    String header = _socket.readStringUntil('\n');
    header.trim();
    if (line == 0) {
      statusLine = header;
      if (statusLine.indexOf("101") < 0) {
        // 401 here means the hub wants a token we did not send.
        fail(statusLine.indexOf("401") >= 0 ? "server rejected token" : "upgrade refused");
        return false;
      }
      continue;
    }
    if (header.length() == 0) {
      // End of headers.
      if (!sawUpgrade) {
        fail("not a websocket server");
        return false;
      }
      return true;
    }
    String lower = header;
    lower.toLowerCase();
    if (lower.startsWith("upgrade:") && lower.indexOf("websocket") >= 0) sawUpgrade = true;
  }

  fail("too many headers");
  return false;
}

void WsClient::loop() {
  if (_state != CONNECTED) return;

  if (!_socket.connected()) {
    fail("connection lost");
    _socket.stop();
    return;
  }

  while (_socket.available() > 0) {
    if (_rxLength >= WS_RX_CAPACITY) {
      fail("receive buffer overflow");
      disconnect();
      return;
    }
    const int read = _socket.read(_rx + _rxLength, WS_RX_CAPACITY - _rxLength);
    if (read <= 0) break;
    _rxLength += (size_t)read;
    _lastTrafficAt = millis();
    parseFrames();
    if (_state != CONNECTED) return;
  }

  const uint32_t now = millis();
  if (now - _lastPingAt > kPingIntervalMs) {
    _lastPingAt = now;
    if (!sendFrame(OP_PING, nullptr, 0)) {
      fail("ping failed");
      disconnect();
      return;
    }
  }
  if (now - _lastTrafficAt > kIdleTimeoutMs) {
    fail("no traffic from server");
    disconnect();
  }
}

void WsClient::parseFrames() {
  size_t offset = 0;

  for (;;) {
    const size_t available = _rxLength - offset;
    if (available < 2) break;

    const uint8_t *frame = _rx + offset;
    const bool fin = (frame[0] & 0x80) != 0;
    const uint8_t opcode = frame[0] & 0x0f;
    const bool masked = (frame[1] & 0x80) != 0;
    uint64_t length = frame[1] & 0x7f;
    size_t headerLength = 2;

    if (length == 126) {
      if (available < 4) break;
      length = ((uint64_t)frame[2] << 8) | frame[3];
      headerLength = 4;
    } else if (length == 127) {
      if (available < 10) break;
      length = 0;
      for (int i = 0; i < 8; i++) length = (length << 8) | frame[2 + i];
      headerLength = 10;
    }

    // The hub never masks (servers must not) and never sends anything huge.
    if (masked) {
      fail("masked frame from server");
      disconnect();
      return;
    }
    if (length > WS_RX_CAPACITY) {
      fail("frame too large");
      disconnect();
      return;
    }
    if (available < headerLength + (size_t)length) break;

    const uint8_t *payload = frame + headerLength;
    offset += headerLength + (size_t)length;

    switch (opcode) {
      case OP_PING:
        sendFrame(OP_PONG, payload, (size_t)length);
        break;

      case OP_PONG:
        break;

      case OP_CLOSE:
        fail("server closed the connection");
        sendFrame(OP_CLOSE, nullptr, 0);
        disconnect();
        return;

      case OP_CONTINUATION:
      case OP_TEXT:
      case OP_BINARY: {
        if (opcode != OP_CONTINUATION) _messageLength = 0;
        if (opcode != OP_CONTINUATION) _messageOpcode = opcode;
        if (_messageLength + (size_t)length >= WS_RX_CAPACITY) {
          fail("message too large");
          disconnect();
          return;
        }
        memcpy(_message + _messageLength, payload, (size_t)length);
        _messageLength += (size_t)length;
        if (fin) {
          if (_messageOpcode == OP_TEXT && _handler) {
            _message[_messageLength] = '\0';
            _handler((char *)_message, _messageLength, _handlerContext);
          }
          _messageLength = 0;
          _messageOpcode = 0;
        }
        break;
      }

      default:
        // An opcode we do not know is a protocol error; drop the link rather
        // than guess at the framing.
        fail("unknown opcode");
        disconnect();
        return;
    }
  }

  if (offset > 0) {
    memmove(_rx, _rx + offset, _rxLength - offset);
    _rxLength -= offset;
  }
}

bool WsClient::sendText(const char *text, size_t length) {
  if (_state != CONNECTED) return false;
  return sendFrame(OP_TEXT, (const uint8_t *)text, length);
}

bool WsClient::sendFrame(uint8_t opcode, const uint8_t *payload, size_t length) {
  if (!_socket.connected()) return false;

  uint8_t header[14];
  size_t headerLength = 0;
  header[headerLength++] = 0x80 | (opcode & 0x0f);

  if (length < 126) {
    header[headerLength++] = 0x80 | (uint8_t)length;
  } else if (length < 65536) {
    header[headerLength++] = 0x80 | 126;
    header[headerLength++] = (uint8_t)(length >> 8);
    header[headerLength++] = (uint8_t)(length & 0xff);
  } else {
    // Nothing the device sends comes close to 64 KiB.
    return false;
  }

  // Client frames must be masked with a fresh random key.
  uint8_t mask[4];
  esp_fill_random(mask, sizeof(mask));
  memcpy(header + headerLength, mask, 4);
  headerLength += 4;

  if (_socket.write(header, headerLength) != headerLength) return false;
  if (length == 0) return true;

  // Mask in place in a small stack buffer so a long prompt does not need a
  // second heap allocation.
  uint8_t chunk[128];
  size_t sent = 0;
  while (sent < length) {
    const size_t remaining = length - sent;
    const size_t count = remaining < sizeof(chunk) ? remaining : sizeof(chunk);
    for (size_t i = 0; i < count; i++) {
      chunk[i] = payload[sent + i] ^ mask[(sent + i) & 3];
    }
    if (_socket.write(chunk, count) != count) return false;
    sent += count;
  }
  return true;
}

void WsClient::disconnect() {
  if (_state == CONNECTED) sendFrame(OP_CLOSE, nullptr, 0);
  _socket.stop();
  _state = DISCONNECTED;
  _rxLength = 0;
  _messageLength = 0;
  _messageOpcode = 0;
}

void WsClient::fail(const char *reason) {
  _lastError = reason;
  // Always leave CONNECTING behind too, so a refused connect does not strand
  // the state machine half-open.
  _state = DISCONNECTED;
}
