/**
 * @file ui_terminal.h
 * The scrolling terminal view: a fixed-width ring buffer of wrapped lines,
 * rendered into a single LVGL label.
 *
 * Rebuilding one label is cheaper than maintaining hundreds of objects, and it
 * keeps the memory cost flat no matter how long a session runs.
 */
#pragma once

#include <lvgl.h>

#include "protocol.h"

/** Create the terminal inside `parent`, filling it. */
bool terminal_init(lv_obj_t *parent);

/** Append text, wrapping to the terminal width and prefixing by stream. */
void terminal_append(LogStream stream, const char *text);

/** Drop all scrollback. */
void terminal_clear();

/** Scroll by whole lines; negative scrolls back through history. */
void terminal_scroll_lines(int lines);

/** Jump to the newest line and resume following. */
void terminal_follow();

/** True when the view is pinned to the newest line. */
bool terminal_is_following();

/** Redraw if anything changed. Called once per UI tick. */
void terminal_refresh();

/** Number of lines currently held. */
uint16_t terminal_line_count();
