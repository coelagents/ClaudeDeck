/**
 * @file config.h
 * Board pinout and compile-time defaults for ClaudeDeck.
 *
 * Pin assignments match the LilyGo T-Deck / T-Deck Plus, as documented in
 * ../../examples/UnitTest/utilities.h.
 */
#pragma once

#include <stdint.h>

#define CLAUDEDECK_VERSION "1.0.0"
#define CLAUDEDECK_PROTOCOL 1

// ---------------------------------------------------------------- board pins

//! Peripheral power rail. Must be HIGH before touching anything on the board.
#define BOARD_POWERON 10

#define BOARD_I2C_SDA 18
#define BOARD_I2C_SCL 8

#define BOARD_SPI_MOSI 41
#define BOARD_SPI_MISO 38
#define BOARD_SPI_SCK 40

#define BOARD_TFT_CS 12
#define BOARD_TFT_DC 11
#define BOARD_SDCARD_CS 39
#define BOARD_RADIO_CS 9

#define BOARD_BL_PIN 42
#define BOARD_TOUCH_INT 16
#define BOARD_KEYBOARD_INT 46
#define BOARD_BAT_ADC 4
#define BOARD_BOOT_PIN 0

// Trackball. Each pin toggles once per detent in one direction; the centre
// press is wired to the BOOT pin.
#define BOARD_TRACKBALL_RIGHT 2   // BOARD_TBOX_G02
#define BOARD_TRACKBALL_UP 3      // BOARD_TBOX_G01
#define BOARD_TRACKBALL_LEFT 1    // BOARD_TBOX_G04
#define BOARD_TRACKBALL_DOWN 15   // BOARD_TBOX_G03
#define BOARD_TRACKBALL_CLICK BOARD_BOOT_PIN

// I2S amplifier (MAX98357A). ClaudeDeck uses it as the buzzer.
#define BOARD_I2S_WS 5
#define BOARD_I2S_BCK 7
#define BOARD_I2S_DOUT 6

// ESP32-C3 keyboard, an I2C slave that returns one ASCII byte per read.
#define KEYBOARD_I2C_ADDRESS 0x55
#define KEYBOARD_BRIGHTNESS_CMD 0x01
#define KEYBOARD_DEFAULT_BRIGHTNESS_CMD 0x02

// ------------------------------------------------------------------- display

#define SCREEN_WIDTH 320
#define SCREEN_HEIGHT 240

#define STATUS_BAR_HEIGHT 14
#define HINT_BAR_HEIGHT 14
#define BODY_TOP STATUS_BAR_HEIGHT
#define BODY_HEIGHT (SCREEN_HEIGHT - STATUS_BAR_HEIGHT - HINT_BAR_HEIGHT)

// The terminal font is 8x8, so the usable grid is fixed and known up front.
#define TERM_CHAR_WIDTH 8
#define TERM_LINE_HEIGHT 10
#define TERM_COLS 38
#define TERM_ROWS 240

// ------------------------------------------------------------------ defaults

#ifndef CLAUDEDECK_WIFI_SSID
#define CLAUDEDECK_WIFI_SSID ""
#endif
#ifndef CLAUDEDECK_WIFI_PASSWORD
#define CLAUDEDECK_WIFI_PASSWORD ""
#endif
#ifndef CLAUDEDECK_HOST
#define CLAUDEDECK_HOST ""
#endif
#ifndef CLAUDEDECK_PORT
#define CLAUDEDECK_PORT 8787
#endif
#ifndef CLAUDEDECK_TOKEN
#define CLAUDEDECK_TOKEN ""
#endif

#define CLAUDEDECK_DISCOVERY_PORT 8788
#define CLAUDEDECK_DISCOVERY_MAGIC "CLAUDEDECK?"
#define CLAUDEDECK_WS_PATH "/deck"

// Largest single WebSocket message we accept. The hub clamps log lines to
// 2000 characters and permission details to 1200, so this has generous room.
#define WS_RX_CAPACITY 6144
#define WS_TX_CAPACITY 1536
