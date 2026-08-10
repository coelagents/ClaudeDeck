/**
 * @file board.h
 * Hardware access for the T-Deck Plus: power, keyboard, trackball, battery.
 */
#pragma once

#include <stdint.h>

/** Trackball motion accumulated since the last poll. */
struct TrackballDelta {
  int8_t dx;
  int8_t dy;
  bool clicked;
};

/**
 * Bring up the peripheral power rail, SPI chip selects, I2C and the trackball.
 * Must run before anything else touches the hardware.
 */
void board_init();

/** True if the ESP32-C3 keyboard answered on I2C during init. */
bool board_keyboard_present();

/**
 * Read one key from the keyboard.
 * @return the ASCII code, or 0 when no key is waiting.
 */
char board_keyboard_read();

/** Keyboard backlight, 0-255. */
void board_set_keyboard_brightness(uint8_t value);

/** Consume trackball movement accumulated since the previous call. */
TrackballDelta board_trackball_take();

/** Battery voltage in millivolts, or 0 if it could not be read. */
uint16_t board_battery_millivolts();

/** Battery charge estimate, 0-100. */
uint8_t board_battery_percent();

/** Display backlight, 0 (off) to 16 (brightest). */
void board_set_brightness(uint8_t value);

/** Current backlight level. */
uint8_t board_get_brightness();
