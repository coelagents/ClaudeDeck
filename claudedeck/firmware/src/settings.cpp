#include "settings.h"

#include <Preferences.h>
#include <string.h>

#include "config.h"

namespace {

Settings s_settings;
Preferences s_prefs;

const char *kNamespace = "claudedeck";

/** Copy into a fixed buffer, always NUL-terminated. */
void copyInto(char *destination, size_t capacity, const char *source) {
  if (!source) source = "";
  strncpy(destination, source, capacity - 1);
  destination[capacity - 1] = '\0';
}

void applyDefaults() {
  memset(&s_settings, 0, sizeof(s_settings));
  copyInto(s_settings.wifiSsid, sizeof(s_settings.wifiSsid), CLAUDEDECK_WIFI_SSID);
  copyInto(s_settings.wifiPassword, sizeof(s_settings.wifiPassword), CLAUDEDECK_WIFI_PASSWORD);
  copyInto(s_settings.host, sizeof(s_settings.host), CLAUDEDECK_HOST);
  copyInto(s_settings.token, sizeof(s_settings.token), CLAUDEDECK_TOKEN);
  s_settings.port = CLAUDEDECK_PORT;
  s_settings.brightness = 12;
  s_settings.keyboardLight = 0;
  s_settings.buzzerVolume = 7;
  s_settings.buzzerMuted = false;
  s_settings.autoDiscover = true;
}

/** Read a string key into a fixed buffer, keeping the current value if unset. */
void loadString(const char *key, char *destination, size_t capacity) {
  if (!s_prefs.isKey(key)) return;
  String value = s_prefs.getString(key, destination);
  copyInto(destination, capacity, value.c_str());
}

}  // namespace

void settings_load() {
  applyDefaults();
  if (!s_prefs.begin(kNamespace, /*readOnly=*/false)) return;

  loadString("ssid", s_settings.wifiSsid, sizeof(s_settings.wifiSsid));
  loadString("pass", s_settings.wifiPassword, sizeof(s_settings.wifiPassword));
  loadString("host", s_settings.host, sizeof(s_settings.host));
  loadString("token", s_settings.token, sizeof(s_settings.token));

  s_settings.port = s_prefs.getUShort("port", s_settings.port);
  s_settings.brightness = s_prefs.getUChar("bright", s_settings.brightness);
  s_settings.keyboardLight = s_prefs.getUChar("kblight", s_settings.keyboardLight);
  s_settings.buzzerVolume = s_prefs.getUChar("buzzvol", s_settings.buzzerVolume);
  s_settings.buzzerMuted = s_prefs.getBool("buzzmute", s_settings.buzzerMuted);
  s_settings.autoDiscover = s_prefs.getBool("discover", s_settings.autoDiscover);
  s_prefs.end();

  // Guard against a corrupt or hand-edited store leaving the device unusable
  // (a zero backlight looks exactly like a dead board).
  if (s_settings.brightness < 1 || s_settings.brightness > 16) s_settings.brightness = 12;
  if (s_settings.buzzerVolume > 10) s_settings.buzzerVolume = 7;
  if (s_settings.port == 0) s_settings.port = CLAUDEDECK_PORT;
}

void settings_save() {
  if (!s_prefs.begin(kNamespace, /*readOnly=*/false)) return;
  s_prefs.putString("ssid", s_settings.wifiSsid);
  s_prefs.putString("pass", s_settings.wifiPassword);
  s_prefs.putString("host", s_settings.host);
  s_prefs.putString("token", s_settings.token);
  s_prefs.putUShort("port", s_settings.port);
  s_prefs.putUChar("bright", s_settings.brightness);
  s_prefs.putUChar("kblight", s_settings.keyboardLight);
  s_prefs.putUChar("buzzvol", s_settings.buzzerVolume);
  s_prefs.putBool("buzzmute", s_settings.buzzerMuted);
  s_prefs.putBool("discover", s_settings.autoDiscover);
  s_prefs.end();
}

Settings &settings() { return s_settings; }

void settings_reset() {
  applyDefaults();
  if (s_prefs.begin(kNamespace, /*readOnly=*/false)) {
    s_prefs.clear();
    s_prefs.end();
  }
  settings_save();
}

bool settings_have_wifi() { return s_settings.wifiSsid[0] != '\0'; }
