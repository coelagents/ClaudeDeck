/**
 * @file ui_theme.h
 * The ClaudeDeck look: pure black and white, fixed-width bitmap type, 1px
 * rules instead of shadows. LVGL's built-in themes are disabled, so every
 * widget is styled from here.
 */
#pragma once

#include <lvgl.h>

/** Build the shared styles. Call once after lv_init(). */
void theme_init();

/** Full-bleed black background with no padding. */
lv_obj_t *theme_screen_root(lv_obj_t *parent);

/** A bordered black panel. */
lv_obj_t *theme_panel(lv_obj_t *parent);

/** A borderless container, for grouping without drawing anything. */
lv_obj_t *theme_group(lv_obj_t *parent);

/** An inverted bar (white background, black text), for status and hints. */
lv_obj_t *theme_bar(lv_obj_t *parent, lv_coord_t height);

/** White-on-black label in the 8px terminal font. */
lv_obj_t *theme_label(lv_obj_t *parent, const char *text);

/** White-on-black label in the 16px font, for headings. */
lv_obj_t *theme_heading(lv_obj_t *parent, const char *text);

/** Black-on-white label, for use inside a theme_bar(). */
lv_obj_t *theme_bar_label(lv_obj_t *parent, const char *text);

/** A bordered button that inverts when selected or pressed. */
lv_obj_t *theme_button(lv_obj_t *parent, const char *text, lv_event_cb_t handler,
                       void *userData);

/** Change a button's caption. */
void theme_button_set_text(lv_obj_t *button, const char *text);

/** Highlight a button as the keyboard/trackball selection. */
void theme_button_set_selected(lv_obj_t *button, bool selected);

/** A single-pixel horizontal rule. */
lv_obj_t *theme_rule(lv_obj_t *parent);

/** A text area styled as a terminal input line, with a block cursor. */
lv_obj_t *theme_input(lv_obj_t *parent);
