/**
 * @file wsclient.h
 * A minimal RFC 6455 WebSocket client over WiFiClient.
 *
 * ClaudeDeck talks to its own hub on the local network, exchanging short JSON
 * text frames. That is a small enough slice of the protocol to implement
 * directly, which keeps the firmware free of a WebSocket library and keeps the
 * two ends of the wire in one head.
 */
#pragma once

#include <WiFiClient.h>
#include <stdint.h>

/**
 * Called with a complete text message. The buffer is mutable and NUL-
 * terminated so the handler can parse it in place (ArduinoJson's zero-copy
 * mode needs a writable buffer); it is only valid for the duration of the call.
 */
typedef void (*WsTextHandler)(char *text, size_t length, void *context);

class WsClient {
 public:
  enum State { DISCONNECTED, CONNECTING, CONNECTED };

  WsClient();
  ~WsClient();

  /** Allocate the receive buffer. Returns false if memory could not be had. */
  bool begin();

  /**
   * Open a connection and perform the HTTP upgrade. Blocking, but bounded by
   * the socket timeout.
   *
   * @param token optional shared secret, sent as a ?token= query parameter
   */
  bool connectTo(const char *host, uint16_t port, const char *path, const char *token);

  /** Pump the socket: read frames, answer pings, detect a dead peer. */
  void loop();

  /** Send a text frame. Returns false if it could not be queued. */
  bool sendText(const char *text, size_t length);

  /** Close politely, then drop the socket. */
  void disconnect();

  bool isConnected() const { return _state == CONNECTED; }
  State state() const { return _state; }

  /** Reason the last connection attempt or session ended, for the UI. */
  const char *lastError() const { return _lastError; }

  void onText(WsTextHandler handler, void *context) {
    _handler = handler;
    _handlerContext = context;
  }

 private:
  bool performHandshake(const char *host, uint16_t port, const char *path, const char *token);
  void parseFrames();
  bool sendFrame(uint8_t opcode, const uint8_t *payload, size_t length);
  void fail(const char *reason);

  WiFiClient _socket;
  State _state;
  uint8_t *_rx;
  size_t _rxLength;
  uint8_t *_message;      //!< reassembly buffer for fragmented messages
  size_t _messageLength;
  uint8_t _messageOpcode;
  uint32_t _lastTrafficAt;
  uint32_t _lastPingAt;
  const char *_lastError;
  WsTextHandler _handler;
  void *_handlerContext;
};
