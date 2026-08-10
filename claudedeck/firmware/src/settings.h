/**
 * @file settings.h
 * Persistent configuration, stored in NVS and editable on the device.
 */
#pragma once

#include <stdint.h>

struct Settings {
  char wifiSsid[33];
  char wifiPassword[65];
  char host[41];      //!< hub address; empty means "discover over UDP"
  uint16_t port;
  char token[41];     //!< optional shared secret
  uint8_t brightness;      //!< display backlight, 1-16
  uint8_t keyboardLight;   //!< keyboard backlight, 0-255
  uint8_t buzzerVolume;    //!< 0-10
  bool buzzerMuted;
  bool autoDiscover;
};

/** Load settings from NVS, falling back to the build-time defaults. */
void settings_load();

/** Persist the current settings. */
void settings_save();

/** Mutable access to the live settings. */
Settings &settings();

/** Reset everything to the build-time defaults and persist. */
void settings_reset();

/** True when there is enough configuration to attempt a WiFi connection. */
bool settings_have_wifi();
