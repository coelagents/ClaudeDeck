/**
 * @file lv_conf.h
 * LVGL configuration for ClaudeDeck (LVGL 8.4, LilyGo T-Deck Plus).
 *
 * Only the options that differ from LVGL's built-in defaults are listed;
 * lv_conf_internal.h fills in everything else. The build finds this file
 * because include/ is on the include path and LV_CONF_INCLUDE_SIMPLE is set.
 */

#ifndef LV_CONF_H
#define LV_CONF_H

#include <stdint.h>

/*====================
   COLOR SETTINGS
 *====================*/

/* The ST7789 is RGB565; ClaudeDeck only ever draws black and white, but the
 * panel still wants 16-bit pixels. */
#define LV_COLOR_DEPTH 16
#define LV_COLOR_16_SWAP 1

/*=========================
   MEMORY SETTINGS
 *=========================*/

/* Use the system allocator. The ESP32-S3 heap is far larger than any pool we
 * would size by hand, and the terminal buffer is sized explicitly anyway. */
#define LV_MEM_CUSTOM 1
#define LV_MEM_CUSTOM_INCLUDE <stdlib.h>
#define LV_MEM_CUSTOM_ALLOC   malloc
#define LV_MEM_CUSTOM_FREE    free
#define LV_MEM_CUSTOM_REALLOC realloc

#define LV_MEM_BUF_MAX_NUM 16

/*====================
   HAL SETTINGS
 *====================*/

#define LV_DISP_DEF_REFR_PERIOD 20
#define LV_INDEV_DEF_READ_PERIOD 20

#define LV_TICK_CUSTOM 1
#define LV_TICK_CUSTOM_INCLUDE "Arduino.h"
#define LV_TICK_CUSTOM_SYS_TIME_EXPR (millis())

#define LV_DPI_DEF 130

/*=======================
 * FEATURE CONFIGURATION
 *=======================*/

/* Keep the shadow/blur draw paths out of the build: a monochrome terminal has
 * no use for them and they are the most expensive part of the renderer. */
#define LV_DRAW_COMPLEX 1
#define LV_SHADOW_CACHE_SIZE 0
#define LV_IMG_CACHE_DEF_SIZE 0

#define LV_USE_LOG 0

/* Asserts stay on for the ones that catch real firmware bugs cheaply. */
#define LV_USE_ASSERT_NULL 1
#define LV_USE_ASSERT_MALLOC 1
#define LV_USE_ASSERT_STYLE 0
#define LV_USE_ASSERT_MEM_INTEGRITY 0
#define LV_USE_ASSERT_OBJ 0

/*==================
 *   FONT USAGE
 *===================*/

/* unscii is a fixed-width 8px bitmap font: the whole point of the ClaudeDeck
 * look, and the reason the server folds everything down to ASCII. */
#define LV_FONT_UNSCII_8  1
#define LV_FONT_UNSCII_16 1

/* Montserrat stays available for the boot banner's larger glyphs. */
#define LV_FONT_MONTSERRAT_14 1
#define LV_FONT_MONTSERRAT_16 0
#define LV_FONT_MONTSERRAT_20 0

#define LV_FONT_DEFAULT &lv_font_unscii_8

/*==================
 *  WIDGET USAGE
 *================*/

/* ClaudeDeck draws its whole UI from base objects, labels, buttons and one
 * text area; menus are buttons in a flex container rather than lv_list. */
#define LV_USE_ARC        0
#define LV_USE_BAR        0
#define LV_USE_BTN        1
#define LV_USE_BTNMATRIX  0
#define LV_USE_CANVAS     0
#define LV_USE_CHECKBOX   0
#define LV_USE_DROPDOWN   0
#define LV_USE_IMG        0
#define LV_USE_LABEL      1
#define LV_USE_LINE       0
#define LV_USE_ROLLER     0
#define LV_USE_SLIDER     0
#define LV_USE_SWITCH     0
#define LV_USE_TEXTAREA   1
#define LV_USE_TABLE      0

#define LV_LABEL_TEXT_SELECTION 0
#define LV_LABEL_LONG_TXT_HINT 1

/*==================
 * EXTRA COMPONENTS
 *==================*/

#define LV_USE_ANIMIMG    0
#define LV_USE_CALENDAR   0
#define LV_USE_CHART      0
#define LV_USE_COLORWHEEL 0
#define LV_USE_IMGBTN     0
#define LV_USE_KEYBOARD   0
#define LV_USE_LED        0
#define LV_USE_LIST       0
#define LV_USE_MENU       0
#define LV_USE_METER      0
#define LV_USE_MSGBOX     0
#define LV_USE_SPAN       0
#define LV_USE_SPINBOX    0
#define LV_USE_SPINNER    0
#define LV_USE_TABVIEW    0
#define LV_USE_TILEVIEW   0
#define LV_USE_WIN        0

/*==================
 *     THEMES
 *==================*/

/* No theme. ClaudeDeck styles every widget explicitly so the result is pure
 * black and white rather than the default theme's greys. */
#define LV_USE_THEME_DEFAULT 0
#define LV_USE_THEME_BASIC 0
#define LV_USE_THEME_MONO 0

/*==================
 *   EXAMPLES/DEMOS
 *==================*/

#define LV_BUILD_EXAMPLES 0

#endif /* LV_CONF_H */
