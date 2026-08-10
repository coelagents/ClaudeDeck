/**
 * ClaudeDeck — LilyGo T-Deck Plus firmware.
 *
 * A handheld front end for Claude Code: it mirrors the session's output as a
 * monochrome terminal, buzzes and asks for approval when Claude wants to run
 * something, and sends prompts and commands back over WiFi.
 *
 * Everything runs from loop() on core 1 (the buzzer gets its own task on core
 * 0), which keeps LVGL single-threaded and means inbound protocol messages can
 * touch the UI directly.
 */

#include <Arduino.h>

#include "board.h"
#include "buzzer.h"
#include "config.h"
#include "display.h"
#include "net.h"
#include "settings.h"
#include "ui.h"

namespace {

/** Nothing to show the user without a display, so say it on serial and stop. */
[[noreturn]] void halt(const char *reason) {
  for (;;) {
    Serial.printf("ClaudeDeck: fatal: %s\n", reason);
    delay(2000);
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(50);
  Serial.println("ClaudeDeck " CLAUDEDECK_VERSION " starting");

  settings_load();
  board_init();

  if (!display_init()) halt("could not allocate the LVGL draw buffer");

  ui_init();

  // Backlight last: the first thing on screen is the finished UI, not a
  // half-drawn boot sequence.
  board_set_brightness(settings().brightness);
  board_set_keyboard_brightness(settings().keyboardLight);

  buzzer_init();
  buzzer_set_muted(settings().buzzerMuted);
  buzzer_set_volume(settings().buzzerVolume);

  net_init();

  if (!board_keyboard_present()) {
    ui_local_log(STREAM_ERROR, "keyboard not detected on I2C 0x55");
  }
  if (!display_touch_present()) {
    ui_local_log(STREAM_ERROR, "touch controller not detected");
  }
  if (!settings_have_wifi()) {
    ui_local_log(STREAM_SYSTEM, "no WiFi configured");
    ui_local_log(STREAM_SYSTEM, "click the trackball > Settings");
  }

  buzzer_play(BUZZ_CHIRP);
}

void loop() {
  net_loop();
  buzzer_tick();
  ui_tick();
  delay(2);
}
