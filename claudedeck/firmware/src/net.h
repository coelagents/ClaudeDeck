/**
 * @file net.h
 * WiFi association, hub discovery, and the ClaudeDeck protocol session.
 *
 * Everything here runs from the main loop, so inbound messages are dispatched
 * straight into the UI without a queue or a lock.
 */
#pragma once

#include <stdint.h>

enum LinkState {
  LINK_WIFI_DOWN = 0,
  LINK_WIFI_CONNECTING,
  LINK_DISCOVERING,
  LINK_CONNECTING,
  LINK_UP,
};

void net_init();
void net_loop();

LinkState net_link_state();

/** One short line describing the link, for the status bar. */
const char *net_link_text();

/** Last error from WiFi or the WebSocket, or "" when healthy. */
const char *net_last_error();

/** Resolved hub address ("" until discovery succeeds). */
const char *net_hub_host();
uint16_t net_hub_port();

int8_t net_wifi_rssi();
const char *net_ip_address();

/** Drop the link and start over. Called after settings change. */
void net_reconnect();

// ---------------------------------------------------------------- outbound

/** Send a prompt typed on the deck to the active Claude Code session. */
bool net_send_prompt(const char *text);

/** Answer a permission request: "allow", "allow_always" or "deny". */
bool net_send_decision(const char *reqId, const char *choice);

/** Answer an input request. */
bool net_send_answer(const char *reqId, const char *text, bool cancelled);

/** Send a control command: interrupt, clear, hold, release, refresh. */
bool net_send_command(const char *name);

/** Ask the hub to make a different session the active one. */
bool net_select_session(const char *sessionId);
