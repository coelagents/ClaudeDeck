/**
 * @file ui.h
 * The ClaudeDeck user interface: a monochrome, terminal-styled LVGL front end.
 *
 * The network layer calls the ui_on_* entry points directly from the main
 * loop; the screens call back into net.h to send.
 */
#pragma once

#include <stdint.h>

#include "protocol.h"

#define UI_MAX_SESSIONS 6

struct SessionSummary {
  char id[24];
  char title[33];
  char status[10];
  bool hold;
  uint8_t queued;
};

/** Build the screens. Call after the display and LVGL are up. */
void ui_init();

/** Pump input polling and LVGL. Call from loop(). */
void ui_tick();

// ------------------------------------------------------- inbound from the hub

void ui_on_link_changed();
void ui_on_welcome(const char *server, const char *session);
void ui_on_sessions(const SessionSummary *list, uint8_t count, const char *activeId);
void ui_on_log(LogStream stream, const char *text, bool replay);
void ui_on_state(const DeckState &state);
void ui_on_permission(const PermissionRequest &request);
void ui_on_ask(const AskRequest &request);
void ui_on_notify(const char *level, const char *text, const char *buzz);
void ui_on_cancel(const char *reqId);
void ui_on_clear();

/** Write a line into the terminal locally, without involving the hub. */
void ui_local_log(LogStream stream, const char *fmt, ...);

/** Show a transient message in the hint bar. */
void ui_toast(const char *text);
