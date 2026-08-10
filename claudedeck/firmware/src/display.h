/**
 * @file display.h
 * ST7789 panel, GT911 touch, and the LVGL display/input drivers.
 */
#pragma once

#include <stdint.h>

/**
 * Initialise the panel, the touch controller and LVGL.
 * @return false if the LVGL draw buffer could not be allocated.
 */
bool display_init();

/** True if the GT911 answered during init; touch input is skipped if not. */
bool display_touch_present();
