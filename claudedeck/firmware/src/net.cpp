#include "net.h"

#include <ArduinoJson.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <new>
#include <string.h>

#include "config.h"
#include "protocol.h"
#include "settings.h"
#include "ui.h"
#include "wsclient.h"

namespace {

constexpr uint32_t kWifiRetryMs = 8000;
constexpr uint32_t kDiscoveryProbeMs = 2000;
constexpr uint32_t kDiscoveryGiveUpMs = 20000;
constexpr uint32_t kReconnectMinMs = 2000;
constexpr uint32_t kReconnectMaxMs = 30000;

LinkState s_state = LINK_WIFI_DOWN;
const char *s_error = "";

WsClient s_ws;
WiFiUDP s_udp;
bool s_udpOpen = false;

char s_hubHost[41] = "";
uint16_t s_hubPort = CLAUDEDECK_PORT;

uint32_t s_nextWifiAttemptAt = 0;
uint32_t s_nextProbeAt = 0;
uint32_t s_discoveryStartedAt = 0;
uint32_t s_nextConnectAt = 0;
uint32_t s_backoffMs = kReconnectMinMs;

// Reused so a burst of messages does not thrash the heap.
DynamicJsonDocument *s_in = nullptr;
StaticJsonDocument<1024> s_out;
char s_txBuffer[WS_TX_CAPACITY];

/** Copy a JSON string field into a fixed buffer, always NUL-terminated. */
void copyField(JsonVariantConst value, char *destination, size_t capacity) {
  const char *text = value.is<const char *>() ? value.as<const char *>() : nullptr;
  if (!text) {
    destination[0] = '\0';
    return;
  }
  strncpy(destination, text, capacity - 1);
  destination[capacity - 1] = '\0';
}

bool sendEnvelope() {
  const size_t length = serializeJson(s_out, s_txBuffer, sizeof(s_txBuffer));
  s_out.clear();
  // serializeJson truncates rather than failing, so a result that fills the
  // buffer means the message did not fit.
  if (length == 0 || length >= sizeof(s_txBuffer) - 1) {
    s_error = "message too large";
    return false;
  }
  return s_ws.sendText(s_txBuffer, length);
}

/** Start an outbound envelope of the given type and return its payload node. */
JsonObject beginEnvelope(const char *type) {
  s_out.clear();
  s_out["v"] = CLAUDEDECK_PROTOCOL;
  s_out["t"] = type;
  return s_out.createNestedObject("d");
}

void handleWelcome(JsonObjectConst payload) {
  const char *server = payload["server"] | "claudedeck";
  const char *session = payload["session"] | "";
  ui_on_welcome(server, session);

  SessionSummary list[UI_MAX_SESSIONS];
  uint8_t count = 0;
  JsonArrayConst sessions = payload["sessions"];
  for (JsonVariantConst entry : sessions) {
    if (count >= UI_MAX_SESSIONS) break;
    copyField(entry["id"], list[count].id, sizeof(list[count].id));
    copyField(entry["title"], list[count].title, sizeof(list[count].title));
    copyField(entry["status"], list[count].status, sizeof(list[count].status));
    list[count].hold = entry["hold"] | false;
    list[count].queued = entry["queued"] | 0;
    count++;
  }
  ui_on_sessions(list, count, session);
}

void handleState(JsonObjectConst payload) {
  DeckState state;
  memset(&state, 0, sizeof(state));
  state.status = protocol_status_from_name(payload["status"] | "offline");
  copyField(payload["session"], state.session, sizeof(state.session));
  copyField(payload["title"], state.title, sizeof(state.title));
  copyField(payload["model"], state.model, sizeof(state.model));
  copyField(payload["detail"], state.detail, sizeof(state.detail));
  state.hold = payload["hold"] | false;
  state.queued = payload["queued"] | 0;
  state.sessions = payload["sessions"] | 0;
  state.pending = payload["pending"] | 0;
  ui_on_state(state);
}

void handlePermission(JsonObjectConst payload) {
  PermissionRequest request;
  memset(&request, 0, sizeof(request));
  copyField(payload["reqId"], request.reqId, sizeof(request.reqId));
  copyField(payload["tool"], request.tool, sizeof(request.tool));
  copyField(payload["title"], request.title, sizeof(request.title));
  copyField(payload["detail"], request.detail, sizeof(request.detail));
  copyField(payload["risk"], request.risk, sizeof(request.risk));
  request.timeoutMs = payload["timeoutMs"] | 120000;
  request.active = true;
  ui_on_permission(request);
}

void handleAsk(JsonObjectConst payload) {
  AskRequest request;
  memset(&request, 0, sizeof(request));
  copyField(payload["reqId"], request.reqId, sizeof(request.reqId));
  copyField(payload["title"], request.title, sizeof(request.title));
  copyField(payload["placeholder"], request.placeholder, sizeof(request.placeholder));
  request.timeoutMs = payload["timeoutMs"] | 300000;
  request.active = true;
  ui_on_ask(request);
}

/** Dispatch one decoded frame from the hub. */
void onMessage(char *text, size_t length, void *) {
  if (!s_in) return;
  s_in->clear();
  const DeserializationError error = deserializeJson(*s_in, text, length);
  if (error) {
    ui_local_log(STREAM_ERROR, "bad frame: %s", error.c_str());
    return;
  }

  JsonObjectConst root = s_in->as<JsonObjectConst>();
  const char *type = root["t"] | "";
  JsonObjectConst payload = root["d"];

  if (strcmp(type, "log") == 0) {
    ui_on_log(protocol_stream_from_name(payload["stream"] | "system"), payload["text"] | "",
              payload["replay"] | false);
  } else if (strcmp(type, "state") == 0) {
    handleState(payload);
  } else if (strcmp(type, "permission") == 0) {
    handlePermission(payload);
  } else if (strcmp(type, "ask") == 0) {
    handleAsk(payload);
  } else if (strcmp(type, "notify") == 0) {
    ui_on_notify(payload["level"] | "info", payload["text"] | "", payload["buzz"] | "beep");
  } else if (strcmp(type, "welcome") == 0) {
    handleWelcome(payload);
  } else if (strcmp(type, "clear") == 0) {
    ui_on_clear();
  } else if (strcmp(type, "cancel") == 0) {
    ui_on_cancel(payload["reqId"] | "");
  } else if (strcmp(type, "ping") == 0) {
    beginEnvelope("pong");
    sendEnvelope();
  } else if (strcmp(type, "pong") == 0 || strcmp(type, "result") == 0) {
    // Nothing to do: `result` is only an acknowledgement.
  }
}

void sendHello() {
  JsonObject payload = beginEnvelope("hello");
  payload["name"] = "T-Deck Plus";
  payload["fw"] = CLAUDEDECK_VERSION;
  payload["dev"] = "t-deck-plus";
  payload["proto"] = CLAUDEDECK_PROTOCOL;
  sendEnvelope();
}

void setState(LinkState state) {
  if (s_state == state) return;
  s_state = state;
  ui_on_link_changed();
}

// --------------------------------------------------------------- discovery

void openDiscoverySocket() {
  if (s_udpOpen) return;
  s_udpOpen = s_udp.begin(0) == 1;
}

void sendDiscoveryProbe() {
  openDiscoverySocket();
  if (!s_udpOpen) return;
  IPAddress broadcast = WiFi.localIP();
  broadcast[3] = 255;  // subnet-directed broadcast: routers pass it, 255.255.255.255 often not
  if (s_udp.beginPacket(broadcast, CLAUDEDECK_DISCOVERY_PORT) == 1) {
    s_udp.write((const uint8_t *)CLAUDEDECK_DISCOVERY_MAGIC, strlen(CLAUDEDECK_DISCOVERY_MAGIC));
    s_udp.endPacket();
  }
  if (s_udp.beginPacket(IPAddress(255, 255, 255, 255), CLAUDEDECK_DISCOVERY_PORT) == 1) {
    s_udp.write((const uint8_t *)CLAUDEDECK_DISCOVERY_MAGIC, strlen(CLAUDEDECK_DISCOVERY_MAGIC));
    s_udp.endPacket();
  }
}

/** @return true when a hub answered and s_hubHost/s_hubPort are now set. */
bool pollDiscoveryReply() {
  if (!s_udpOpen) return false;
  const int size = s_udp.parsePacket();
  if (size <= 0) return false;

  char buffer[192];
  const int read = s_udp.read(buffer, sizeof(buffer) - 1);
  if (read <= 0) return false;
  buffer[read] = '\0';

  StaticJsonDocument<256> reply;
  if (deserializeJson(reply, buffer, (size_t)read)) return false;
  if (strcmp(reply["service"] | "", "claudedeck") != 0) return false;

  // Trust the packet's source address over the advertised one: a host with
  // several interfaces may advertise the wrong side.
  const IPAddress from = s_udp.remoteIP();
  snprintf(s_hubHost, sizeof(s_hubHost), "%u.%u.%u.%u", from[0], from[1], from[2], from[3]);
  s_hubPort = reply["port"] | CLAUDEDECK_PORT;
  ui_local_log(STREAM_SYSTEM, "found hub %s:%u", s_hubHost, (unsigned)s_hubPort);
  return true;
}

}  // namespace

void net_init() {
  s_in = new (std::nothrow) DynamicJsonDocument(4096);
  if (!s_in) {
    s_error = "out of memory";
    return;
  }
  s_ws.begin();
  s_ws.onText(onMessage, nullptr);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.setSleep(false);
  s_nextWifiAttemptAt = 0;
}

void net_loop() {
  const uint32_t now = millis();

  // 1. WiFi association.
  if (WiFi.status() != WL_CONNECTED) {
    if (s_state == LINK_UP || s_state == LINK_CONNECTING) s_ws.disconnect();
    setState(settings_have_wifi() ? LINK_WIFI_CONNECTING : LINK_WIFI_DOWN);
    // A hub we found by discovery may not be there next time we come up.
    if (settings().host[0] == '\0') s_hubHost[0] = '\0';

    if (settings_have_wifi() && (int32_t)(now - s_nextWifiAttemptAt) >= 0) {
      s_nextWifiAttemptAt = now + kWifiRetryMs;
      WiFi.begin(settings().wifiSsid, settings().wifiPassword);
      s_error = "";
    }
    return;
  }

  // 2. Where is the hub?
  if (s_hubHost[0] == '\0') {
    if (settings().host[0] != '\0') {
      strncpy(s_hubHost, settings().host, sizeof(s_hubHost) - 1);
      s_hubHost[sizeof(s_hubHost) - 1] = '\0';
      s_hubPort = settings().port;
    } else if (settings().autoDiscover) {
      if (s_state != LINK_DISCOVERING) {
        setState(LINK_DISCOVERING);
        s_discoveryStartedAt = now;
        s_nextProbeAt = 0;
      }
      if (pollDiscoveryReply()) {
        setState(LINK_CONNECTING);
      } else {
        if ((int32_t)(now - s_nextProbeAt) >= 0) {
          s_nextProbeAt = now + kDiscoveryProbeMs;
          sendDiscoveryProbe();
        }
        if (now - s_discoveryStartedAt > kDiscoveryGiveUpMs) {
          s_error = "no hub found on this network";
          s_discoveryStartedAt = now;  // keep trying, but stop spinning silently
        }
        return;
      }
    } else {
      s_error = "no server configured";
      setState(LINK_WIFI_CONNECTING);
      return;
    }
  }

  // 3. The protocol session.
  if (s_ws.isConnected()) {
    setState(LINK_UP);
    s_backoffMs = kReconnectMinMs;
    s_ws.loop();
    if (!s_ws.isConnected()) {
      s_error = s_ws.lastError();
      ui_local_log(STREAM_ERROR, "link lost: %s", s_error);
      setState(LINK_CONNECTING);
      s_nextConnectAt = millis() + s_backoffMs;
    }
    return;
  }

  setState(LINK_CONNECTING);
  if ((int32_t)(now - s_nextConnectAt) < 0) return;

  if (s_ws.connectTo(s_hubHost, s_hubPort, CLAUDEDECK_WS_PATH, settings().token)) {
    s_error = "";
    s_backoffMs = kReconnectMinMs;
    sendHello();
    setState(LINK_UP);
    return;
  }

  s_error = s_ws.lastError();
  s_nextConnectAt = millis() + s_backoffMs;
  s_backoffMs = s_backoffMs * 2 > kReconnectMaxMs ? kReconnectMaxMs : s_backoffMs * 2;

  // A hub we discovered may have moved; fall back to discovery next round.
  if (settings().host[0] == '\0') s_hubHost[0] = '\0';
}

LinkState net_link_state() { return s_state; }

const char *net_link_text() {
  switch (s_state) {
    case LINK_WIFI_DOWN: return settings_have_wifi() ? "NO WIFI" : "SETUP";
    case LINK_WIFI_CONNECTING: return "WIFI..";
    case LINK_DISCOVERING: return "SEEK..";
    case LINK_CONNECTING: return "LINK..";
    case LINK_UP: return "ONLINE";
    default: return "?";
  }
}

const char *net_last_error() { return s_error ? s_error : ""; }

const char *net_hub_host() { return s_hubHost; }

uint16_t net_hub_port() { return s_hubPort; }

int8_t net_wifi_rssi() { return WiFi.status() == WL_CONNECTED ? (int8_t)WiFi.RSSI() : 0; }

const char *net_ip_address() {
  static char buffer[16];
  if (WiFi.status() != WL_CONNECTED) return "0.0.0.0";
  const IPAddress ip = WiFi.localIP();
  snprintf(buffer, sizeof(buffer), "%u.%u.%u.%u", ip[0], ip[1], ip[2], ip[3]);
  return buffer;
}

void net_reconnect() {
  s_ws.disconnect();
  WiFi.disconnect();
  s_hubHost[0] = '\0';
  s_backoffMs = kReconnectMinMs;
  s_nextConnectAt = 0;
  s_nextWifiAttemptAt = 0;
  s_error = "";
  setState(LINK_WIFI_CONNECTING);
}

// ---------------------------------------------------------------- outbound

bool net_send_prompt(const char *text) {
  if (!s_ws.isConnected() || !text || !*text) return false;
  JsonObject payload = beginEnvelope("prompt");
  payload["text"] = text;
  return sendEnvelope();
}

bool net_send_decision(const char *reqId, const char *choice) {
  if (!s_ws.isConnected()) return false;
  JsonObject payload = beginEnvelope("decision");
  payload["reqId"] = reqId;
  payload["choice"] = choice;
  return sendEnvelope();
}

bool net_send_answer(const char *reqId, const char *text, bool cancelled) {
  if (!s_ws.isConnected()) return false;
  JsonObject payload = beginEnvelope("answer");
  payload["reqId"] = reqId;
  payload["text"] = cancelled ? "" : text;
  payload["cancelled"] = cancelled;
  return sendEnvelope();
}

bool net_send_command(const char *name) {
  if (!s_ws.isConnected()) return false;
  JsonObject payload = beginEnvelope("cmd");
  payload["name"] = name;
  return sendEnvelope();
}

bool net_select_session(const char *sessionId) {
  if (!s_ws.isConnected()) return false;
  JsonObject payload = beginEnvelope("cmd");
  payload["name"] = "select_session";
  payload["session"] = sessionId;
  return sendEnvelope();
}
