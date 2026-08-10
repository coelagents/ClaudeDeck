#include "protocol.h"

#include <string.h>

SessionStatus protocol_status_from_name(const char *name) {
  if (!name) return STATUS_OFFLINE;
  if (strcmp(name, "idle") == 0) return STATUS_IDLE;
  if (strcmp(name, "thinking") == 0) return STATUS_THINKING;
  if (strcmp(name, "tool") == 0) return STATUS_TOOL;
  if (strcmp(name, "waiting") == 0) return STATUS_WAITING;
  if (strcmp(name, "error") == 0) return STATUS_ERROR;
  return STATUS_OFFLINE;
}

const char *protocol_status_name(SessionStatus status) {
  switch (status) {
    case STATUS_IDLE: return "IDLE";
    case STATUS_THINKING: return "THINK";
    case STATUS_TOOL: return "TOOL";
    case STATUS_WAITING: return "WAIT";
    case STATUS_ERROR: return "ERR";
    default: return "OFF";
  }
}

LogStream protocol_stream_from_name(const char *name) {
  if (!name) return STREAM_SYSTEM;
  if (strcmp(name, "assistant") == 0) return STREAM_ASSISTANT;
  if (strcmp(name, "user") == 0) return STREAM_USER;
  if (strcmp(name, "tool") == 0) return STREAM_TOOL;
  if (strcmp(name, "error") == 0) return STREAM_ERROR;
  return STREAM_SYSTEM;
}

const char *protocol_stream_prefix(LogStream stream) {
  switch (stream) {
    case STREAM_USER: return "> ";
    case STREAM_TOOL: return "$ ";
    case STREAM_SYSTEM: return "# ";
    case STREAM_ERROR: return "! ";
    default: return "";
  }
}
