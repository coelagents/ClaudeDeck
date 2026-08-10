/**
 * @file protocol.h
 * Device-side view of the ClaudeDeck wire protocol.
 * See ../../docs/PROTOCOL.md for the authoritative specification.
 */
#pragma once

#include <stdint.h>

/** What the Claude Code session is doing, as shown in the status bar. */
enum SessionStatus {
  STATUS_OFFLINE = 0,
  STATUS_IDLE,
  STATUS_THINKING,
  STATUS_TOOL,
  STATUS_WAITING,
  STATUS_ERROR,
};

/** Log line styling. The terminal renders one prefix character per stream. */
enum LogStream {
  STREAM_ASSISTANT = 0,
  STREAM_USER,
  STREAM_TOOL,
  STREAM_SYSTEM,
  STREAM_ERROR,
};

SessionStatus protocol_status_from_name(const char *name);
const char *protocol_status_name(SessionStatus status);
LogStream protocol_stream_from_name(const char *name);

/** The line prefix the terminal draws for a stream, e.g. "$ " for tools. */
const char *protocol_stream_prefix(LogStream stream);

/** Mirror of the hub's `state` message. */
struct DeckState {
  SessionStatus status;
  char session[24];
  char title[41];
  char model[24];
  char detail[64];
  bool hold;
  uint8_t queued;
  uint8_t sessions;
  uint8_t pending;
};

/** Mirror of the hub's `permission` message. */
struct PermissionRequest {
  char reqId[24];
  char tool[24];
  char title[81];
  char detail[801];
  char risk[8];
  uint32_t timeoutMs;
  bool active;
};

/** Mirror of the hub's `ask` message. */
struct AskRequest {
  char reqId[24];
  char title[121];
  char placeholder[33];
  uint32_t timeoutMs;
  bool active;
};
