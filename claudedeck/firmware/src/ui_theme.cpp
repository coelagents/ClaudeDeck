#include "ui_theme.h"

#include "config.h"

namespace {

lv_style_t s_root;
lv_style_t s_panel;
lv_style_t s_group;
lv_style_t s_bar;
lv_style_t s_text;
lv_style_t s_heading;
lv_style_t s_barText;
lv_style_t s_button;
lv_style_t s_buttonPressed;
lv_style_t s_input;
lv_style_t s_cursor;

/** Strip the padding, borders and scrollbars LVGL adds to a bare object. */
void makePlain(lv_style_t *style) {
  lv_style_set_radius(style, 0);
  lv_style_set_border_width(style, 0);
  lv_style_set_outline_width(style, 0);
  lv_style_set_shadow_width(style, 0);
  lv_style_set_pad_all(style, 0);
  lv_style_set_pad_row(style, 0);
  lv_style_set_pad_column(style, 0);
}

}  // namespace

void theme_init() {
  lv_style_init(&s_root);
  makePlain(&s_root);
  lv_style_set_bg_color(&s_root, lv_color_black());
  lv_style_set_bg_opa(&s_root, LV_OPA_COVER);
  lv_style_set_text_color(&s_root, lv_color_white());
  lv_style_set_text_font(&s_root, &lv_font_unscii_8);

  lv_style_init(&s_panel);
  makePlain(&s_panel);
  lv_style_set_bg_color(&s_panel, lv_color_black());
  lv_style_set_bg_opa(&s_panel, LV_OPA_COVER);
  lv_style_set_border_color(&s_panel, lv_color_white());
  lv_style_set_border_width(&s_panel, 1);
  lv_style_set_pad_all(&s_panel, 3);
  lv_style_set_text_color(&s_panel, lv_color_white());
  lv_style_set_text_font(&s_panel, &lv_font_unscii_8);

  lv_style_init(&s_group);
  makePlain(&s_group);
  lv_style_set_bg_opa(&s_group, LV_OPA_TRANSP);
  lv_style_set_text_color(&s_group, lv_color_white());
  lv_style_set_text_font(&s_group, &lv_font_unscii_8);

  // Inverted: the status and hint bars are the only white areas on screen,
  // which is what makes the layout readable without any colour.
  lv_style_init(&s_bar);
  makePlain(&s_bar);
  lv_style_set_bg_color(&s_bar, lv_color_white());
  lv_style_set_bg_opa(&s_bar, LV_OPA_COVER);
  lv_style_set_pad_left(&s_bar, 2);
  lv_style_set_pad_right(&s_bar, 2);
  lv_style_set_text_color(&s_bar, lv_color_black());
  lv_style_set_text_font(&s_bar, &lv_font_unscii_8);

  lv_style_init(&s_text);
  lv_style_set_text_color(&s_text, lv_color_white());
  lv_style_set_text_font(&s_text, &lv_font_unscii_8);
  lv_style_set_text_line_space(&s_text, TERM_LINE_HEIGHT - 8);

  lv_style_init(&s_heading);
  lv_style_set_text_color(&s_heading, lv_color_white());
  lv_style_set_text_font(&s_heading, &lv_font_unscii_16);

  lv_style_init(&s_barText);
  lv_style_set_text_color(&s_barText, lv_color_black());
  lv_style_set_text_font(&s_barText, &lv_font_unscii_8);

  lv_style_init(&s_button);
  makePlain(&s_button);
  lv_style_set_bg_color(&s_button, lv_color_black());
  lv_style_set_bg_opa(&s_button, LV_OPA_COVER);
  lv_style_set_border_color(&s_button, lv_color_white());
  lv_style_set_border_width(&s_button, 1);
  lv_style_set_pad_hor(&s_button, 4);
  lv_style_set_pad_ver(&s_button, 3);
  lv_style_set_text_color(&s_button, lv_color_white());
  lv_style_set_text_font(&s_button, &lv_font_unscii_8);

  lv_style_init(&s_buttonPressed);
  lv_style_set_bg_color(&s_buttonPressed, lv_color_white());
  lv_style_set_text_color(&s_buttonPressed, lv_color_black());

  lv_style_init(&s_input);
  makePlain(&s_input);
  lv_style_set_bg_color(&s_input, lv_color_black());
  lv_style_set_bg_opa(&s_input, LV_OPA_COVER);
  lv_style_set_border_color(&s_input, lv_color_white());
  lv_style_set_border_width(&s_input, 1);
  lv_style_set_pad_all(&s_input, 3);
  lv_style_set_text_color(&s_input, lv_color_white());
  lv_style_set_text_font(&s_input, &lv_font_unscii_8);
  lv_style_set_text_line_space(&s_input, 2);

  // Without a theme there is no cursor style at all, so draw a classic solid
  // block that blinks.
  lv_style_init(&s_cursor);
  lv_style_set_bg_color(&s_cursor, lv_color_white());
  lv_style_set_bg_opa(&s_cursor, LV_OPA_COVER);
  lv_style_set_border_width(&s_cursor, 0);
  lv_style_set_anim_time(&s_cursor, 500);
}

lv_obj_t *theme_screen_root(lv_obj_t *parent) {
  lv_obj_t *object = lv_obj_create(parent);
  lv_obj_remove_style_all(object);
  lv_obj_add_style(object, &s_root, LV_PART_MAIN);
  lv_obj_set_size(object, SCREEN_WIDTH, SCREEN_HEIGHT);
  lv_obj_set_pos(object, 0, 0);
  lv_obj_clear_flag(object, LV_OBJ_FLAG_SCROLLABLE);
  return object;
}

lv_obj_t *theme_panel(lv_obj_t *parent) {
  lv_obj_t *object = lv_obj_create(parent);
  lv_obj_remove_style_all(object);
  lv_obj_add_style(object, &s_panel, LV_PART_MAIN);
  lv_obj_clear_flag(object, LV_OBJ_FLAG_SCROLLABLE);
  return object;
}

lv_obj_t *theme_group(lv_obj_t *parent) {
  lv_obj_t *object = lv_obj_create(parent);
  lv_obj_remove_style_all(object);
  lv_obj_add_style(object, &s_group, LV_PART_MAIN);
  lv_obj_clear_flag(object, LV_OBJ_FLAG_SCROLLABLE);
  return object;
}

lv_obj_t *theme_bar(lv_obj_t *parent, lv_coord_t height) {
  lv_obj_t *object = lv_obj_create(parent);
  lv_obj_remove_style_all(object);
  lv_obj_add_style(object, &s_bar, LV_PART_MAIN);
  lv_obj_set_size(object, SCREEN_WIDTH, height);
  lv_obj_clear_flag(object, LV_OBJ_FLAG_SCROLLABLE);
  return object;
}

lv_obj_t *theme_label(lv_obj_t *parent, const char *text) {
  lv_obj_t *label = lv_label_create(parent);
  lv_obj_remove_style_all(label);
  lv_obj_add_style(label, &s_text, LV_PART_MAIN);
  lv_label_set_text(label, text ? text : "");
  return label;
}

lv_obj_t *theme_heading(lv_obj_t *parent, const char *text) {
  lv_obj_t *label = lv_label_create(parent);
  lv_obj_remove_style_all(label);
  lv_obj_add_style(label, &s_heading, LV_PART_MAIN);
  lv_label_set_text(label, text ? text : "");
  return label;
}

lv_obj_t *theme_bar_label(lv_obj_t *parent, const char *text) {
  lv_obj_t *label = lv_label_create(parent);
  lv_obj_remove_style_all(label);
  lv_obj_add_style(label, &s_barText, LV_PART_MAIN);
  lv_label_set_text(label, text ? text : "");
  return label;
}

lv_obj_t *theme_button(lv_obj_t *parent, const char *text, lv_event_cb_t handler,
                       void *userData) {
  lv_obj_t *button = lv_btn_create(parent);
  lv_obj_remove_style_all(button);
  lv_obj_add_style(button, &s_button, LV_PART_MAIN);
  lv_obj_add_style(button, &s_buttonPressed, LV_PART_MAIN | LV_STATE_PRESSED);
  lv_obj_add_style(button, &s_buttonPressed, LV_PART_MAIN | LV_STATE_CHECKED);
  lv_obj_set_height(button, LV_SIZE_CONTENT);
  lv_obj_clear_flag(button, LV_OBJ_FLAG_SCROLLABLE);

  lv_obj_t *label = lv_label_create(button);
  lv_obj_remove_style_all(label);
  lv_obj_add_style(label, &s_text, LV_PART_MAIN);
  lv_label_set_text(label, text ? text : "");
  lv_obj_center(label);
  // The caption inherits the button's colours so it inverts along with it.
  lv_obj_set_style_text_color(label, lv_color_white(), LV_PART_MAIN);

  if (handler) lv_obj_add_event_cb(button, handler, LV_EVENT_CLICKED, userData);
  return button;
}

void theme_button_set_text(lv_obj_t *button, const char *text) {
  lv_obj_t *label = lv_obj_get_child(button, 0);
  if (label) lv_label_set_text(label, text ? text : "");
}

void theme_button_set_selected(lv_obj_t *button, bool selected) {
  lv_obj_t *label = lv_obj_get_child(button, 0);
  if (selected) {
    lv_obj_add_state(button, LV_STATE_CHECKED);
    if (label) lv_obj_set_style_text_color(label, lv_color_black(), LV_PART_MAIN);
  } else {
    lv_obj_clear_state(button, LV_STATE_CHECKED);
    if (label) lv_obj_set_style_text_color(label, lv_color_white(), LV_PART_MAIN);
  }
}

lv_obj_t *theme_rule(lv_obj_t *parent) {
  lv_obj_t *rule = lv_obj_create(parent);
  lv_obj_remove_style_all(rule);
  lv_obj_set_height(rule, 1);
  lv_obj_set_style_bg_color(rule, lv_color_white(), LV_PART_MAIN);
  lv_obj_set_style_bg_opa(rule, LV_OPA_COVER, LV_PART_MAIN);
  lv_obj_clear_flag(rule, LV_OBJ_FLAG_SCROLLABLE);
  return rule;
}

lv_obj_t *theme_input(lv_obj_t *parent) {
  lv_obj_t *input = lv_textarea_create(parent);
  lv_obj_remove_style_all(input);
  lv_obj_add_style(input, &s_input, LV_PART_MAIN);
  // No state filter: the deck has no LVGL input group, so the text area never
  // enters LV_STATE_FOCUSED on its own and a filtered cursor would never draw.
  lv_obj_add_style(input, &s_cursor, LV_PART_CURSOR);
  lv_textarea_set_cursor_click_pos(input, false);
  lv_obj_set_style_text_color(input, lv_color_white(), LV_PART_TEXTAREA_PLACEHOLDER);
  lv_obj_set_style_text_opa(input, LV_OPA_50, LV_PART_TEXTAREA_PLACEHOLDER);
  return input;
}
