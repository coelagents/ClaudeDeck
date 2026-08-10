#include "ui_terminal.h"

#include <Arduino.h>
#include <string.h>

#include "config.h"
#include "ui_theme.h"

namespace {

constexpr size_t kLineStride = TERM_COLS + 1;  // room for the NUL
constexpr uint32_t kRefreshIntervalMs = 80;    // coalesce bursts of output

lv_obj_t *s_container = nullptr;
lv_obj_t *s_label = nullptr;

char *s_lines = nullptr;   //!< TERM_ROWS x kLineStride ring buffer
char *s_render = nullptr;  //!< flattened text handed to the label

uint16_t s_head = 0;   //!< index of the oldest line
uint16_t s_count = 0;  //!< lines currently stored
bool s_dirty = true;
bool s_follow = true;
lv_coord_t s_scrollY = 0;
uint32_t s_lastRefreshAt = 0;

char *lineAt(uint16_t index) { return s_lines + (size_t)index * kLineStride; }

/** Append one already-wrapped line to the ring, evicting the oldest if full. */
void pushLine(const char *text, size_t length) {
  if (length > TERM_COLS) length = TERM_COLS;

  uint16_t slot;
  if (s_count < TERM_ROWS) {
    slot = (s_head + s_count) % TERM_ROWS;
    s_count++;
  } else {
    slot = s_head;
    s_head = (s_head + 1) % TERM_ROWS;
  }

  char *destination = lineAt(slot);
  memcpy(destination, text, length);
  destination[length] = '\0';
  s_dirty = true;
}

/**
 * Emit one logical line, wrapped to the terminal width. The first physical
 * line carries `prefix`; continuations are indented so wrapped output stays
 * visually attached to the line that started it.
 */
void emitWrapped(const char *prefix, const char *text, size_t length) {
  char line[kLineStride];
  const size_t prefixLength = strlen(prefix);
  size_t position = 0;
  bool first = true;

  if (length == 0) {
    // Preserve blank lines: they are how Claude separates paragraphs.
    memcpy(line, prefix, prefixLength);
    pushLine(line, prefixLength);
    return;
  }

  while (position < length) {
    const size_t indent = first ? prefixLength : 2;
    const size_t room = TERM_COLS - indent;
    size_t take = length - position;
    if (take > room) {
      take = room;
      // Prefer to break at the last space, but only if that keeps most of the
      // line; otherwise a long path or URL would leave the row nearly empty.
      size_t breakAt = take;
      while (breakAt > room / 2 && text[position + breakAt] != ' ') breakAt--;
      if (breakAt > room / 2) take = breakAt;
    }

    size_t out = 0;
    if (first) {
      memcpy(line, prefix, prefixLength);
      out = prefixLength;
    } else {
      line[out++] = ' ';
      line[out++] = ' ';
    }
    memcpy(line + out, text + position, take);
    out += take;
    pushLine(line, out);

    position += take;
    // Swallow the space we broke on so it does not start the next line.
    while (position < length && text[position] == ' ') position++;
    first = false;
  }
}

/** Rebuild the flattened text and push it to the label. */
void rebuild() {
  size_t out = 0;
  for (uint16_t i = 0; i < s_count; i++) {
    const char *line = lineAt((s_head + i) % TERM_ROWS);
    const size_t length = strlen(line);
    memcpy(s_render + out, line, length);
    out += length;
    if (i + 1 < s_count) s_render[out++] = '\n';
  }
  s_render[out] = '\0';

  lv_label_set_text(s_label, s_render);
  lv_obj_update_layout(s_container);

  const lv_coord_t viewHeight = lv_obj_get_content_height(s_container);
  const lv_coord_t contentHeight = lv_obj_get_height(s_label);
  const lv_coord_t maxScroll = contentHeight > viewHeight ? contentHeight - viewHeight : 0;

  if (s_follow) {
    s_scrollY = maxScroll;
  } else if (s_scrollY > maxScroll) {
    s_scrollY = maxScroll;
  }
  lv_obj_scroll_to_y(s_container, s_scrollY, LV_ANIM_OFF);
}

}  // namespace

bool terminal_init(lv_obj_t *parent) {
  s_lines = (char *)ps_malloc((size_t)TERM_ROWS * kLineStride);
  if (!s_lines) s_lines = (char *)malloc((size_t)TERM_ROWS * kLineStride);
  // Worst case every line is full and each needs a newline after it.
  s_render = (char *)ps_malloc((size_t)TERM_ROWS * kLineStride + 1);
  if (!s_render) s_render = (char *)malloc((size_t)TERM_ROWS * kLineStride + 1);
  if (!s_lines || !s_render) return false;

  s_head = 0;
  s_count = 0;
  s_render[0] = '\0';

  s_container = theme_group(parent);
  lv_obj_set_size(s_container, SCREEN_WIDTH, BODY_HEIGHT);
  lv_obj_set_pos(s_container, 0, 0);
  lv_obj_set_style_pad_left(s_container, 2, LV_PART_MAIN);
  lv_obj_set_style_pad_right(s_container, 2, LV_PART_MAIN);
  lv_obj_set_style_pad_top(s_container, 1, LV_PART_MAIN);
  lv_obj_add_flag(s_container, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_set_scroll_dir(s_container, LV_DIR_VER);
  lv_obj_set_scrollbar_mode(s_container, LV_SCROLLBAR_MODE_OFF);

  s_label = theme_label(s_container, "");
  // Text is already wrapped to TERM_COLS, which fits inside the label width;
  // WRAP mode is used anyway because it is the mode that reports an accurate
  // content height, which the scroll maths depends on.
  lv_label_set_long_mode(s_label, LV_LABEL_LONG_WRAP);
  lv_obj_set_width(s_label, SCREEN_WIDTH - 4);
  lv_obj_set_pos(s_label, 0, 0);

  return true;
}

void terminal_append(LogStream stream, const char *text) {
  if (!s_lines || !text) return;
  const char *prefix = protocol_stream_prefix(stream);

  // Split on newlines first; each segment is then wrapped independently.
  const char *cursor = text;
  for (;;) {
    const char *newline = strchr(cursor, '\n');
    const size_t length = newline ? (size_t)(newline - cursor) : strlen(cursor);
    emitWrapped(prefix, cursor, length);
    if (!newline) break;
    cursor = newline + 1;
  }
}

void terminal_clear() {
  s_head = 0;
  s_count = 0;
  s_scrollY = 0;
  s_follow = true;
  s_dirty = true;
}

void terminal_scroll_lines(int lines) {
  if (!s_container) return;
  const lv_coord_t viewHeight = lv_obj_get_content_height(s_container);
  const lv_coord_t contentHeight = lv_obj_get_height(s_label);
  const lv_coord_t maxScroll = contentHeight > viewHeight ? contentHeight - viewHeight : 0;

  lv_coord_t target = s_scrollY + (lv_coord_t)(lines * TERM_LINE_HEIGHT);
  if (target < 0) target = 0;
  if (target > maxScroll) target = maxScroll;

  s_scrollY = target;
  // Reaching the bottom re-arms auto-follow, which is what you expect after
  // scrolling back to catch up.
  s_follow = (target >= maxScroll);
  lv_obj_scroll_to_y(s_container, s_scrollY, LV_ANIM_OFF);
}

void terminal_follow() {
  s_follow = true;
  s_dirty = true;
}

bool terminal_is_following() { return s_follow; }

void terminal_refresh() {
  if (!s_dirty || !s_label) return;
  const uint32_t now = millis();
  if (now - s_lastRefreshAt < kRefreshIntervalMs) return;
  s_lastRefreshAt = now;
  s_dirty = false;
  rebuild();
}

uint16_t terminal_line_count() { return s_count; }
