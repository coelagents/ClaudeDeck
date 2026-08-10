#include "board.h"

#include <Arduino.h>
#include <SPI.h>
#include <Wire.h>

#include "config.h"

namespace {

bool s_keyboardPresent = false;
uint8_t s_brightness = 0;

// The trackball reports movement by toggling one GPIO per detent, so an
// interrupt on either edge counts one step. Counters are drained by the UI.
volatile int16_t s_ballX = 0;
volatile int16_t s_ballY = 0;

void IRAM_ATTR onBallRight() { s_ballX++; }
void IRAM_ATTR onBallLeft() { s_ballX--; }
void IRAM_ATTR onBallUp() { s_ballY--; }
void IRAM_ATTR onBallDown() { s_ballY++; }

}  // namespace

void board_init() {
  // The whole peripheral rail, display included, is behind this pin.
  pinMode(BOARD_POWERON, OUTPUT);
  digitalWrite(BOARD_POWERON, HIGH);

  // Park every SPI chip select high before the bus starts, or the display and
  // the SD card will fight over it.
  pinMode(BOARD_SDCARD_CS, OUTPUT);
  pinMode(BOARD_RADIO_CS, OUTPUT);
  pinMode(BOARD_TFT_CS, OUTPUT);
  digitalWrite(BOARD_SDCARD_CS, HIGH);
  digitalWrite(BOARD_RADIO_CS, HIGH);
  digitalWrite(BOARD_TFT_CS, HIGH);

  pinMode(BOARD_SPI_MISO, INPUT_PULLUP);
  SPI.begin(BOARD_SPI_SCK, BOARD_SPI_MISO, BOARD_SPI_MOSI);

  pinMode(BOARD_TRACKBALL_UP, INPUT_PULLUP);
  pinMode(BOARD_TRACKBALL_DOWN, INPUT_PULLUP);
  pinMode(BOARD_TRACKBALL_LEFT, INPUT_PULLUP);
  pinMode(BOARD_TRACKBALL_RIGHT, INPUT_PULLUP);
  pinMode(BOARD_TRACKBALL_CLICK, INPUT_PULLUP);

  attachInterrupt(digitalPinToInterrupt(BOARD_TRACKBALL_RIGHT), onBallRight, CHANGE);
  attachInterrupt(digitalPinToInterrupt(BOARD_TRACKBALL_LEFT), onBallLeft, CHANGE);
  attachInterrupt(digitalPinToInterrupt(BOARD_TRACKBALL_UP), onBallUp, CHANGE);
  attachInterrupt(digitalPinToInterrupt(BOARD_TRACKBALL_DOWN), onBallDown, CHANGE);

  pinMode(BOARD_BL_PIN, OUTPUT);
  digitalWrite(BOARD_BL_PIN, LOW);

  // The keyboard's ESP32-C3 needs a moment after the rail comes up.
  delay(500);
  Wire.begin(BOARD_I2C_SDA, BOARD_I2C_SCL);

  Wire.beginTransmission(KEYBOARD_I2C_ADDRESS);
  s_keyboardPresent = (Wire.endTransmission() == 0);
  if (s_keyboardPresent) {
    board_set_keyboard_brightness(0);
  }
}

bool board_keyboard_present() { return s_keyboardPresent; }

char board_keyboard_read() {
  if (!s_keyboardPresent) return 0;
  if (Wire.requestFrom((int)KEYBOARD_I2C_ADDRESS, (int)1) != 1) return 0;
  int value = Wire.read();
  // The slave returns 0 when nothing was pressed, and -1 on a failed read.
  return (value <= 0) ? 0 : (char)value;
}

void board_set_keyboard_brightness(uint8_t value) {
  if (!s_keyboardPresent) return;
  Wire.beginTransmission(KEYBOARD_I2C_ADDRESS);
  Wire.write(KEYBOARD_BRIGHTNESS_CMD);
  Wire.write(value);
  Wire.endTransmission();
}

TrackballDelta board_trackball_take() {
  TrackballDelta delta = {0, 0, false};

  noInterrupts();
  int16_t x = s_ballX;
  int16_t y = s_ballY;
  s_ballX = 0;
  s_ballY = 0;
  interrupts();

  // Clamp rather than wrap: a fast flick should scroll a lot, not overflow.
  delta.dx = (int8_t)constrain(x, -100, 100);
  delta.dy = (int8_t)constrain(y, -100, 100);

  // The centre press is a plain button, debounced on the falling edge.
  static bool wasDown = false;
  static uint32_t lastChange = 0;
  bool isDown = digitalRead(BOARD_TRACKBALL_CLICK) == LOW;
  uint32_t now = millis();
  if (isDown != wasDown && (now - lastChange) > 40) {
    lastChange = now;
    wasDown = isDown;
    delta.clicked = isDown;
  }

  return delta;
}

uint16_t board_battery_millivolts() {
  // The ADC sits behind a 2:1 divider on the battery rail.
  uint32_t total = 0;
  for (int i = 0; i < 8; i++) total += analogReadMilliVolts(BOARD_BAT_ADC);
  return (uint16_t)((total / 8) * 2);
}

uint8_t board_battery_percent() {
  uint16_t mv = board_battery_millivolts();
  if (mv < 3000) return 0;  // no battery fitted, or the reading is nonsense
  if (mv >= 4200) return 100;
  if (mv <= 3300) return 0;
  return (uint8_t)(((uint32_t)(mv - 3300) * 100) / 900);
}

void board_set_brightness(uint8_t value) {
  // The backlight driver is a one-wire dimmer with 16 levels: each pulse steps
  // one level down, and it wraps around from the darkest back to the brightest.
  static const uint8_t steps = 16;
  if (value > steps) value = steps;

  if (value == 0) {
    digitalWrite(BOARD_BL_PIN, LOW);
    delay(3);
    s_brightness = 0;
    return;
  }
  if (s_brightness == 0) {
    digitalWrite(BOARD_BL_PIN, HIGH);
    s_brightness = steps;
    delayMicroseconds(30);
  }

  int from = steps - s_brightness;
  int to = steps - value;
  int pulses = (steps + to - from) % steps;
  for (int i = 0; i < pulses; i++) {
    digitalWrite(BOARD_BL_PIN, LOW);
    digitalWrite(BOARD_BL_PIN, HIGH);
  }
  s_brightness = value;
}

uint8_t board_get_brightness() { return s_brightness; }
