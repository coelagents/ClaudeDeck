#include "display.h"

#include <Arduino.h>
#include <TFT_eSPI.h>
#include <Wire.h>
#include <lvgl.h>

#include "TouchDrvGT911.hpp"
#include "board.h"
#include "config.h"

namespace {

TFT_eSPI s_tft;
TouchDrvGT911 s_touch;
bool s_touchPresent = false;

// A partial draw buffer: a full-screen buffer costs 150 KB and forces a whole
// panel repaint for every blinking cursor. Eighty lines is enough that the
// terminal repaints in a couple of chunks.
constexpr uint32_t kBufferLines = 80;

lv_disp_draw_buf_t s_drawBuffer;
lv_color_t *s_pixels = nullptr;

void flush(lv_disp_drv_t *driver, const lv_area_t *area, lv_color_t *colors) {
  const uint32_t width = area->x2 - area->x1 + 1;
  const uint32_t height = area->y2 - area->y1 + 1;

  s_tft.startWrite();
  s_tft.setAddrWindow(area->x1, area->y1, width, height);
  s_tft.pushColors((uint16_t *)&colors->full, width * height, false);
  s_tft.endWrite();

  lv_disp_flush_ready(driver);
}

void readTouch(lv_indev_drv_t *, lv_indev_data_t *data) {
  data->state = LV_INDEV_STATE_REL;
  if (!s_touchPresent) return;

  int16_t x[1];
  int16_t y[1];
  if (s_touch.getPoint(x, y, 1) > 0) {
    data->state = LV_INDEV_STATE_PR;
    data->point.x = x[0];
    data->point.y = y[0];
  }
}

}  // namespace

bool display_init() {
  s_tft.begin();
  s_tft.setRotation(1);
  s_tft.fillScreen(TFT_BLACK);

  pinMode(BOARD_TOUCH_INT, INPUT);
  delay(20);

  s_touch.setPins(-1, BOARD_TOUCH_INT);
  s_touchPresent = s_touch.begin(Wire, GT911_SLAVE_ADDRESS_L);
  if (s_touchPresent) {
    // The panel is mounted rotated relative to the controller's native axes.
    s_touch.setMaxCoordinates(SCREEN_WIDTH, SCREEN_HEIGHT);
    s_touch.setSwapXY(true);
    s_touch.setMirrorXY(false, true);
  }

  lv_init();

  const uint32_t pixelCount = SCREEN_WIDTH * kBufferLines;
  s_pixels = (lv_color_t *)ps_malloc(pixelCount * sizeof(lv_color_t));
  if (!s_pixels) s_pixels = (lv_color_t *)malloc(pixelCount * sizeof(lv_color_t));
  if (!s_pixels) return false;

  lv_disp_draw_buf_init(&s_drawBuffer, s_pixels, nullptr, pixelCount);

  static lv_disp_drv_t displayDriver;
  lv_disp_drv_init(&displayDriver);
  displayDriver.hor_res = SCREEN_WIDTH;
  displayDriver.ver_res = SCREEN_HEIGHT;
  displayDriver.flush_cb = flush;
  displayDriver.draw_buf = &s_drawBuffer;
  lv_disp_drv_register(&displayDriver);

  static lv_indev_drv_t touchDriver;
  lv_indev_drv_init(&touchDriver);
  touchDriver.type = LV_INDEV_TYPE_POINTER;
  touchDriver.read_cb = readTouch;
  lv_indev_drv_register(&touchDriver);

  return true;
}

bool display_touch_present() { return s_touchPresent; }
