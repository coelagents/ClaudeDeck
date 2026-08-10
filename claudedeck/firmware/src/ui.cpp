#include "ui.h"

#include <Arduino.h>
#include <lvgl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "board.h"
#include "buzzer.h"
#include "config.h"
#include "net.h"
#include "settings.h"
#include "ui_terminal.h"
#include "ui_theme.h"

namespace {

// ---------------------------------------------------------------- view state

enum View {
  VIEW_TERMINAL,
  VIEW_COMPOSE,
  VIEW_PERMISSION,
  VIEW_MENU,
  VIEW_SETTINGS,
  VIEW_SESSIONS,
};

/** What the shared text editor is currently collecting. */
enum ComposeMode {
  COMPOSE_MESSAGE,   //!< a prompt for Claude
  COMPOSE_ANSWER,    //!< a reply to an `ask` request
  COMPOSE_SETTING,   //!< editing a settings field in place
};

constexpr uint8_t kMaxListItems = 12;

/** A vertical list of buttons driven by the trackball, number keys or touch. */
struct ListView {
  lv_obj_t *root;
  lv_obj_t *items[kMaxListItems];
  uint8_t count;
  uint8_t selected;
  void (*activate)(uint8_t index);
};

View s_view = VIEW_TERMINAL;

lv_obj_t *s_statusLeft = nullptr;
lv_obj_t *s_statusRight = nullptr;
lv_obj_t *s_hint = nullptr;
lv_obj_t *s_body = nullptr;

lv_obj_t *s_terminalView = nullptr;
lv_obj_t *s_composeView = nullptr;
lv_obj_t *s_composeTitle = nullptr;
lv_obj_t *s_composeInput = nullptr;
lv_obj_t *s_permissionView = nullptr;
lv_obj_t *s_permissionHeader = nullptr;
lv_obj_t *s_permissionTitle = nullptr;
lv_obj_t *s_permissionDetail = nullptr;
lv_obj_t *s_permissionDetailBox = nullptr;
lv_obj_t *s_permissionButtons[3] = {nullptr, nullptr, nullptr};
uint8_t s_permissionChoice = 0;

ListView s_menu = {};
ListView s_settings = {};
ListView s_sessions = {};

DeckState s_state = {};
PermissionRequest s_permission = {};
AskRequest s_ask = {};
uint32_t s_permissionDeadline = 0;

ComposeMode s_composeMode = COMPOSE_MESSAGE;
char *s_settingTarget = nullptr;
size_t s_settingCapacity = 0;
bool s_settingNumeric = false;

SessionSummary s_sessionList[UI_MAX_SESSIONS];
uint8_t s_sessionCount = 0;
char s_activeSession[24] = "";

char s_toast[41] = "";
uint32_t s_toastUntil = 0;
uint32_t s_lastStatusAt = 0;
bool s_resetArmed = false;

// Rebuilding a list deletes its buttons. When the request came from a touch
// event that is a use-after-free on the object still being dispatched, so
// rebuilds are always deferred to the top of the next tick.
bool s_rebuildMenu = false;
bool s_rebuildSettings = false;
bool s_rebuildSessions = false;

void showView(View view);
void refreshStatus();
void refreshHint();
void buildSettingsList();
void buildSessionsList();
void activateMenu(uint8_t index);
void activateSetting(uint8_t index);
void activateSession(uint8_t index);

// -------------------------------------------------------------- list helpers

void listInit(ListView &list, lv_obj_t *parent, void (*activate)(uint8_t)) {
  list.root = theme_group(parent);
  lv_obj_set_size(list.root, SCREEN_WIDTH, BODY_HEIGHT);
  lv_obj_set_pos(list.root, 0, 0);
  lv_obj_set_style_pad_all(list.root, 3, LV_PART_MAIN);
  lv_obj_set_style_pad_row(list.root, 2, LV_PART_MAIN);
  lv_obj_set_flex_flow(list.root, LV_FLEX_FLOW_COLUMN);
  lv_obj_add_flag(list.root, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_set_scroll_dir(list.root, LV_DIR_VER);
  lv_obj_set_scrollbar_mode(list.root, LV_SCROLLBAR_MODE_OFF);
  list.count = 0;
  list.selected = 0;
  list.activate = activate;
}

void listClear(ListView &list) {
  lv_obj_clean(list.root);
  list.count = 0;
  list.selected = 0;
}

void listHighlight(ListView &list);

/** Touching a row both selects and activates it. */
void listTouched(lv_event_t *event) {
  ListView *list = (ListView *)lv_event_get_user_data(event);
  lv_obj_t *target = lv_event_get_target(event);
  if (!list) return;
  for (uint8_t i = 0; i < list->count; i++) {
    if (list->items[i] != target) continue;
    list->selected = i;
    listHighlight(*list);
    if (list->activate) list->activate(i);
    return;
  }
}

lv_obj_t *listAdd(ListView &list, const char *text) {
  if (list.count >= kMaxListItems) return nullptr;
  lv_obj_t *button = theme_button(list.root, text, listTouched, &list);
  lv_obj_set_width(button, LV_PCT(100));
  // Captions are left-aligned so the list reads like a menu, not a row of keys.
  lv_obj_t *label = lv_obj_get_child(button, 0);
  if (label) lv_obj_align(label, LV_ALIGN_LEFT_MID, 0, 0);
  list.items[list.count++] = button;
  return button;
}

void listHighlight(ListView &list) {
  for (uint8_t i = 0; i < list.count; i++) {
    theme_button_set_selected(list.items[i], i == list.selected);
  }
  if (list.count > 0 && list.items[list.selected]) {
    lv_obj_scroll_to_view(list.items[list.selected], LV_ANIM_OFF);
  }
}

void listMove(ListView &list, int delta) {
  if (list.count == 0) return;
  int next = (int)list.selected + delta;
  if (next < 0) next = 0;
  if (next >= (int)list.count) next = list.count - 1;
  list.selected = (uint8_t)next;
  listHighlight(list);
}

void listSetItemText(ListView &list, uint8_t index, const char *text) {
  if (index < list.count) theme_button_set_text(list.items[index], text);
}

// ------------------------------------------------------------------- helpers

/** Truncate into a fixed field, marking the cut with a tilde. */
void fitInto(char *destination, size_t capacity, const char *source) {
  if (!source) source = "";
  const size_t length = strlen(source);
  if (length < capacity) {
    memcpy(destination, source, length + 1);
    return;
  }
  memcpy(destination, source, capacity - 2);
  destination[capacity - 2] = '~';
  destination[capacity - 1] = '\0';
}

bool isPrintable(char c) { return c >= 0x20 && c <= 0x7e; }

void openCompose(ComposeMode mode, const char *title, const char *initial,
                 const char *placeholder) {
  s_composeMode = mode;
  lv_label_set_text(s_composeTitle, title);
  lv_textarea_set_text(s_composeInput, initial ? initial : "");
  lv_textarea_set_placeholder_text(s_composeInput, placeholder ? placeholder : "");
  lv_obj_add_state(s_composeInput, LV_STATE_FOCUSED);
  showView(VIEW_COMPOSE);
}

void submitCompose() {
  const char *text = lv_textarea_get_text(s_composeInput);

  switch (s_composeMode) {
    case COMPOSE_MESSAGE:
      if (text && *text) {
        if (net_send_prompt(text)) {
          ui_toast("sent");
        } else {
          ui_local_log(STREAM_ERROR, "not connected; message not sent");
          ui_toast("offline");
        }
      }
      showView(VIEW_TERMINAL);
      return;

    case COMPOSE_ANSWER:
      if (s_ask.active) {
        net_send_answer(s_ask.reqId, text ? text : "", false);
        s_ask.active = false;
        ui_toast("answered");
      }
      showView(VIEW_TERMINAL);
      return;

    case COMPOSE_SETTING:
      if (s_settingNumeric) {
        const long value = strtol(text ? text : "", nullptr, 10);
        settings().port = (uint16_t)(value > 0 && value < 65536 ? value : CLAUDEDECK_PORT);
        settings_save();
      } else if (s_settingTarget && s_settingCapacity > 0) {
        strncpy(s_settingTarget, text ? text : "", s_settingCapacity - 1);
        s_settingTarget[s_settingCapacity - 1] = '\0';
        settings_save();
      }
      s_settingTarget = nullptr;
      s_settingNumeric = false;
      s_rebuildSettings = true;
      showView(VIEW_SETTINGS);
      return;
  }
}

void cancelCompose() {
  if (s_composeMode == COMPOSE_ANSWER && s_ask.active) {
    net_send_answer(s_ask.reqId, "", true);
    s_ask.active = false;
  }
  if (s_composeMode == COMPOSE_SETTING) {
    s_settingTarget = nullptr;
    s_settingNumeric = false;
    showView(VIEW_SETTINGS);
    return;
  }
  showView(VIEW_TERMINAL);
}

// ---------------------------------------------------------------- permission

void closePermission(const char *choice) {
  if (!s_permission.active) return;
  net_send_decision(s_permission.reqId, choice);
  s_permission.active = false;
  buzzer_stop_repeat();
  ui_local_log(STREAM_SYSTEM, "%s: %s", choice, s_permission.title);
  showView(VIEW_TERMINAL);
}

/** The three permission buttons, in the order they appear on screen. */
const char *const kPermissionChoices[3] = {"allow", "allow_always", "deny"};

void permissionTouched(lv_event_t *event) {
  const uintptr_t index = (uintptr_t)lv_event_get_user_data(event);
  if (index < 3) closePermission(kPermissionChoices[index]);
}

void highlightPermissionChoice() {
  for (uint8_t i = 0; i < 3; i++) {
    theme_button_set_selected(s_permissionButtons[i], i == s_permissionChoice);
  }
}

void refreshPermissionCountdown() {
  if (!s_permission.active) return;
  const int32_t remaining = (int32_t)(s_permissionDeadline - millis());
  char header[41];
  snprintf(header, sizeof(header), "PERMISSION  risk:%-6s %3ds", s_permission.risk,
           remaining > 0 ? (int)(remaining / 1000) : 0);
  lv_label_set_text(s_permissionHeader, header);

  if (remaining <= 0) {
    // The hub applies its own timeout policy; just get out of the way.
    s_permission.active = false;
    buzzer_stop_repeat();
    ui_local_log(STREAM_SYSTEM, "permission request expired");
    showView(VIEW_TERMINAL);
  }
}

// --------------------------------------------------------------------- menu

enum MenuAction {
  MENU_MESSAGE = 0,
  MENU_STOP,
  MENU_HOLD,
  MENU_CLEAR,
  MENU_SESSIONS,
  MENU_SETTINGS,
  MENU_RECONNECT,
  MENU_COUNT,
};

void buildMenu() {
  const uint8_t previous = s_menu.selected;
  listClear(s_menu);
  listAdd(s_menu, "1 Send message");
  listAdd(s_menu, "2 STOP Claude");
  listAdd(s_menu, s_state.hold ? "3 Hold session   [ON]" : "3 Hold session  [OFF]");
  listAdd(s_menu, "4 Clear terminal");
  listAdd(s_menu, "5 Sessions");
  listAdd(s_menu, "6 Settings");
  listAdd(s_menu, "7 Reconnect");
  s_menu.selected = previous < s_menu.count ? previous : 0;
  listHighlight(s_menu);
}

void activateMenu(uint8_t index) {
  switch (index) {
    case MENU_MESSAGE:
      openCompose(COMPOSE_MESSAGE, "MESSAGE TO CLAUDE", "", "type, ENTER to send");
      return;
    case MENU_STOP:
      if (net_send_command("interrupt")) {
        ui_toast("STOP sent");
      } else {
        ui_toast("offline");
      }
      showView(VIEW_TERMINAL);
      return;
    case MENU_HOLD:
      net_send_command(s_state.hold ? "release" : "hold");
      // The hub confirms with a state message; update optimistically so the
      // menu entry does not look stuck.
      s_state.hold = !s_state.hold;
      s_rebuildMenu = true;
      return;
    case MENU_CLEAR:
      terminal_clear();
      net_send_command("clear");
      showView(VIEW_TERMINAL);
      return;
    case MENU_SESSIONS:
      s_rebuildSessions = true;
      showView(VIEW_SESSIONS);
      return;
    case MENU_SETTINGS:
      s_resetArmed = false;
      s_rebuildSettings = true;
      showView(VIEW_SETTINGS);
      return;
    case MENU_RECONNECT:
      net_reconnect();
      ui_toast("reconnecting");
      showView(VIEW_TERMINAL);
      return;
    default:
      return;
  }
}

// ----------------------------------------------------------------- settings

enum SettingRow {
  SETTING_SSID = 0,
  SETTING_PASSWORD,
  SETTING_HOST,
  SETTING_PORT,
  SETTING_TOKEN,
  SETTING_BRIGHTNESS,
  SETTING_KEYBOARD_LIGHT,
  SETTING_BUZZER,
  SETTING_SAVE,
  SETTING_RESET,
  SETTING_COUNT,
};

void buildSettingsList() {
  const uint8_t previous = s_settings.selected;
  listClear(s_settings);
  Settings &config = settings();
  char row[48];

  snprintf(row, sizeof(row), "WiFi SSID  : %s", config.wifiSsid[0] ? config.wifiSsid : "<unset>");
  listAdd(s_settings, row);

  snprintf(row, sizeof(row), "WiFi pass  : %s", config.wifiPassword[0] ? "********" : "<unset>");
  listAdd(s_settings, row);

  snprintf(row, sizeof(row), "Hub host   : %s", config.host[0] ? config.host : "<auto-discover>");
  listAdd(s_settings, row);

  snprintf(row, sizeof(row), "Hub port   : %u", (unsigned)config.port);
  listAdd(s_settings, row);

  snprintf(row, sizeof(row), "Token      : %s", config.token[0] ? "********" : "<none>");
  listAdd(s_settings, row);

  snprintf(row, sizeof(row), "Backlight  : %u/16", (unsigned)config.brightness);
  listAdd(s_settings, row);

  snprintf(row, sizeof(row), "Key light  : %u", (unsigned)config.keyboardLight);
  listAdd(s_settings, row);

  if (config.buzzerMuted) {
    snprintf(row, sizeof(row), "Buzzer     : muted");
  } else {
    snprintf(row, sizeof(row), "Buzzer     : %u/10", (unsigned)config.buzzerVolume);
  }
  listAdd(s_settings, row);

  listAdd(s_settings, "Save & reconnect");
  listAdd(s_settings, s_resetArmed ? "Factory reset - CONFIRM?" : "Factory reset");

  s_settings.selected = previous < s_settings.count ? previous : 0;
  listHighlight(s_settings);
}

void editSetting(char *target, size_t capacity, const char *title, bool numeric) {
  s_settingTarget = target;
  s_settingCapacity = capacity;
  s_settingNumeric = numeric;

  char initial[64];
  if (numeric) {
    snprintf(initial, sizeof(initial), "%u", (unsigned)settings().port);
  } else {
    fitInto(initial, sizeof(initial), target);
  }
  openCompose(COMPOSE_SETTING, title, initial, "");
}

void activateSetting(uint8_t index) {
  Settings &config = settings();
  if (index != SETTING_RESET) s_resetArmed = false;

  switch (index) {
    case SETTING_SSID:
      editSetting(config.wifiSsid, sizeof(config.wifiSsid), "WIFI SSID", false);
      return;
    case SETTING_PASSWORD:
      editSetting(config.wifiPassword, sizeof(config.wifiPassword), "WIFI PASSWORD", false);
      return;
    case SETTING_HOST:
      editSetting(config.host, sizeof(config.host), "HUB HOST (blank = auto)", false);
      return;
    case SETTING_PORT:
      editSetting(nullptr, 0, "HUB PORT", true);
      return;
    case SETTING_TOKEN:
      editSetting(config.token, sizeof(config.token), "SHARED TOKEN", false);
      return;
    case SETTING_BRIGHTNESS:
      config.brightness = config.brightness >= 16 ? 4 : (uint8_t)(config.brightness + 2);
      board_set_brightness(config.brightness);
      settings_save();
      break;
    case SETTING_KEYBOARD_LIGHT:
      config.keyboardLight = config.keyboardLight >= 200 ? 0 : (uint8_t)(config.keyboardLight + 50);
      board_set_keyboard_brightness(config.keyboardLight);
      settings_save();
      break;
    case SETTING_BUZZER:
      // Step up through the volumes, then wrap through "muted".
      if (config.buzzerMuted) {
        config.buzzerMuted = false;
        config.buzzerVolume = 3;
      } else if (config.buzzerVolume >= 10) {
        config.buzzerMuted = true;
      } else {
        config.buzzerVolume = (uint8_t)(config.buzzerVolume + 3);
        if (config.buzzerVolume > 10) config.buzzerVolume = 10;
      }
      buzzer_set_muted(config.buzzerMuted);
      buzzer_set_volume(config.buzzerVolume);
      buzzer_play(BUZZ_BEEP);
      settings_save();
      break;
    case SETTING_SAVE:
      settings_save();
      net_reconnect();
      ui_toast("saved, reconnecting");
      showView(VIEW_TERMINAL);
      return;
    case SETTING_RESET:
      if (!s_resetArmed) {
        s_resetArmed = true;
        ui_toast("press again to confirm");
      } else {
        settings_reset();
        s_resetArmed = false;
        board_set_brightness(settings().brightness);
        net_reconnect();
        ui_toast("factory reset");
      }
      break;
    default:
      return;
  }

  s_rebuildSettings = true;
}

// ----------------------------------------------------------------- sessions

void buildSessionsList() {
  listClear(s_sessions);
  if (s_sessionCount == 0) {
    listAdd(s_sessions, "No sessions yet.");
    listAdd(s_sessions, "Start Claude Code on your");
    listAdd(s_sessions, "computer to see it here.");
  } else {
    char row[48];
    for (uint8_t i = 0; i < s_sessionCount; i++) {
      const bool active = strcmp(s_sessionList[i].id, s_activeSession) == 0;
      snprintf(row, sizeof(row), "%c %-18s %s%s", active ? '*' : ' ', s_sessionList[i].title,
               s_sessionList[i].status, s_sessionList[i].hold ? " H" : "");
      listAdd(s_sessions, row);
    }
  }
  listHighlight(s_sessions);
}

void activateSession(uint8_t index) {
  if (index >= s_sessionCount) return;
  net_select_session(s_sessionList[index].id);
  fitInto(s_activeSession, sizeof(s_activeSession), s_sessionList[index].id);
  ui_toast("switched session");
  showView(VIEW_TERMINAL);
}

// ------------------------------------------------------------ view switching

void showView(View view) {
  s_view = view;
  lv_obj_add_flag(s_terminalView, LV_OBJ_FLAG_HIDDEN);
  lv_obj_add_flag(s_composeView, LV_OBJ_FLAG_HIDDEN);
  lv_obj_add_flag(s_permissionView, LV_OBJ_FLAG_HIDDEN);
  lv_obj_add_flag(s_menu.root, LV_OBJ_FLAG_HIDDEN);
  lv_obj_add_flag(s_settings.root, LV_OBJ_FLAG_HIDDEN);
  lv_obj_add_flag(s_sessions.root, LV_OBJ_FLAG_HIDDEN);

  switch (view) {
    case VIEW_TERMINAL: lv_obj_clear_flag(s_terminalView, LV_OBJ_FLAG_HIDDEN); break;
    case VIEW_COMPOSE: lv_obj_clear_flag(s_composeView, LV_OBJ_FLAG_HIDDEN); break;
    case VIEW_PERMISSION: lv_obj_clear_flag(s_permissionView, LV_OBJ_FLAG_HIDDEN); break;
    case VIEW_MENU: lv_obj_clear_flag(s_menu.root, LV_OBJ_FLAG_HIDDEN); break;
    case VIEW_SETTINGS: lv_obj_clear_flag(s_settings.root, LV_OBJ_FLAG_HIDDEN); break;
    case VIEW_SESSIONS: lv_obj_clear_flag(s_sessions.root, LV_OBJ_FLAG_HIDDEN); break;
  }
  refreshHint();
  refreshStatus();
}

// ------------------------------------------------------------- status & hint

void refreshStatus() {
  char left[41];
  char right[41];

  const char *title = s_state.title[0] ? s_state.title : "CLAUDEDECK";
  fitInto(left, 22, title);

  const uint8_t battery = board_battery_percent();
  snprintf(right, sizeof(right), "%s %s %3u%%", net_link_text(),
           protocol_status_name(s_state.status), (unsigned)battery);

  lv_label_set_text(s_statusLeft, left);
  lv_label_set_text(s_statusRight, right);
}

void refreshHint() {
  if (s_toastUntil > millis() && s_toast[0]) {
    lv_label_set_text(s_hint, s_toast);
    return;
  }

  switch (s_view) {
    case VIEW_TERMINAL: {
      char hint[41];
      if (s_state.queued > 0) {
        snprintf(hint, sizeof(hint), "ENTER msg  CLICK menu  q:%u", (unsigned)s_state.queued);
      } else if (!terminal_is_following()) {
        snprintf(hint, sizeof(hint), "ENTER msg  CLICK menu  BKSP=end");
      } else {
        snprintf(hint, sizeof(hint), "ENTER msg  BALL scroll  CLICK menu");
      }
      lv_label_set_text(s_hint, hint);
      break;
    }
    case VIEW_COMPOSE:
      lv_label_set_text(s_hint, "ENTER send  BKSP del/cancel");
      break;
    case VIEW_PERMISSION:
      lv_label_set_text(s_hint, "Y allow  A session  N deny");
      break;
    case VIEW_MENU:
      lv_label_set_text(s_hint, "BALL move  CLICK pick  BKSP back");
      break;
    case VIEW_SETTINGS:
      lv_label_set_text(s_hint, "CLICK edit  BKSP back");
      break;
    case VIEW_SESSIONS:
      lv_label_set_text(s_hint, "CLICK switch  BKSP back");
      break;
  }
}

// --------------------------------------------------------------- input

void handleKey(char key) {
  switch (s_view) {
    case VIEW_TERMINAL:
      if (key == '\r' || key == '\n') {
        openCompose(COMPOSE_MESSAGE, "MESSAGE TO CLAUDE", "", "type, ENTER to send");
      } else if (key == '\b' || key == 0x7f) {
        terminal_follow();
        refreshHint();
      } else if (isPrintable(key)) {
        // Start typing straight into a new message, like a shell prompt.
        char initial[2] = {key, '\0'};
        openCompose(COMPOSE_MESSAGE, "MESSAGE TO CLAUDE", initial, "");
      }
      return;

    case VIEW_COMPOSE:
      if (key == '\r' || key == '\n') {
        submitCompose();
      } else if (key == '\b' || key == 0x7f) {
        const char *text = lv_textarea_get_text(s_composeInput);
        if (!text || !*text) {
          cancelCompose();
        } else {
          lv_textarea_del_char(s_composeInput);
        }
      } else if (isPrintable(key)) {
        lv_textarea_add_char(s_composeInput, (uint32_t)key);
      }
      return;

    case VIEW_PERMISSION:
      if (key == 'y' || key == 'Y' || key == '\r' || key == '\n') {
        closePermission("allow");
      } else if (key == 'a' || key == 'A') {
        closePermission("allow_always");
      } else if (key == 'n' || key == 'N' || key == '\b' || key == 0x7f) {
        closePermission("deny");
      }
      return;

    case VIEW_MENU:
      if (key >= '1' && key <= '9') {
        const uint8_t index = (uint8_t)(key - '1');
        if (index < s_menu.count) {
          s_menu.selected = index;
          activateMenu(index);
        }
      } else if (key == '\r' || key == '\n') {
        activateMenu(s_menu.selected);
      } else if (key == '\b' || key == 0x7f) {
        showView(VIEW_TERMINAL);
      }
      return;

    case VIEW_SETTINGS:
      if (key == '\r' || key == '\n') {
        activateSetting(s_settings.selected);
      } else if (key == '\b' || key == 0x7f) {
        showView(VIEW_MENU);
      }
      return;

    case VIEW_SESSIONS:
      if (key == '\r' || key == '\n') {
        activateSession(s_sessions.selected);
      } else if (key == '\b' || key == 0x7f) {
        showView(VIEW_MENU);
      }
      return;
  }
}

void handleTrackball(const TrackballDelta &delta) {
  // One detent moves one line. The ball emits several pulses per flick, which
  // is what makes a fast roll page through the log.
  const int steps = delta.dy;

  switch (s_view) {
    case VIEW_TERMINAL:
      if (steps != 0) {
        terminal_scroll_lines(steps);
        refreshHint();
      }
      if (delta.clicked) {
        buildMenu();
        showView(VIEW_MENU);
      }
      return;

    case VIEW_COMPOSE:
      if (delta.clicked) submitCompose();
      return;

    case VIEW_PERMISSION:
      if (steps != 0) lv_obj_scroll_by(s_permissionDetailBox, 0, -steps * TERM_LINE_HEIGHT, LV_ANIM_OFF);
      if (delta.dx != 0) {
        const int next = (int)s_permissionChoice + (delta.dx > 0 ? 1 : -1);
        s_permissionChoice = (uint8_t)(next < 0 ? 0 : (next > 2 ? 2 : next));
        highlightPermissionChoice();
      }
      if (delta.clicked) closePermission(kPermissionChoices[s_permissionChoice]);
      return;

    case VIEW_MENU:
      if (steps != 0) listMove(s_menu, steps);
      if (delta.clicked) activateMenu(s_menu.selected);
      return;

    case VIEW_SETTINGS:
      if (steps != 0) listMove(s_settings, steps);
      if (delta.clicked) activateSetting(s_settings.selected);
      return;

    case VIEW_SESSIONS:
      if (steps != 0) listMove(s_sessions, steps);
      if (delta.clicked) activateSession(s_sessions.selected);
      return;
  }
}

// --------------------------------------------------------------- construction

void buildTerminalView(lv_obj_t *parent) {
  s_terminalView = theme_group(parent);
  lv_obj_set_size(s_terminalView, SCREEN_WIDTH, BODY_HEIGHT);
  lv_obj_set_pos(s_terminalView, 0, 0);
  terminal_init(s_terminalView);
}

void buildComposeView(lv_obj_t *parent) {
  s_composeView = theme_group(parent);
  lv_obj_set_size(s_composeView, SCREEN_WIDTH, BODY_HEIGHT);
  lv_obj_set_pos(s_composeView, 0, 0);
  lv_obj_set_style_pad_all(s_composeView, 3, LV_PART_MAIN);

  s_composeTitle = theme_label(s_composeView, "MESSAGE");
  lv_obj_set_pos(s_composeTitle, 0, 0);

  s_composeInput = theme_input(s_composeView);
  lv_obj_set_size(s_composeInput, SCREEN_WIDTH - 6, BODY_HEIGHT - 18);
  lv_obj_set_pos(s_composeInput, 0, 12);
  lv_textarea_set_max_length(s_composeInput, 480);
}

void buildPermissionView(lv_obj_t *parent) {
  s_permissionView = theme_group(parent);
  lv_obj_set_size(s_permissionView, SCREEN_WIDTH, BODY_HEIGHT);
  lv_obj_set_pos(s_permissionView, 0, 0);
  lv_obj_set_style_pad_all(s_permissionView, 3, LV_PART_MAIN);

  s_permissionHeader = theme_label(s_permissionView, "PERMISSION");
  lv_obj_set_pos(s_permissionHeader, 0, 0);

  s_permissionTitle = theme_label(s_permissionView, "");
  lv_label_set_long_mode(s_permissionTitle, LV_LABEL_LONG_WRAP);
  lv_obj_set_width(s_permissionTitle, SCREEN_WIDTH - 8);
  lv_obj_set_pos(s_permissionTitle, 0, 12);

  s_permissionDetailBox = theme_panel(s_permissionView);
  lv_obj_set_size(s_permissionDetailBox, SCREEN_WIDTH - 8, BODY_HEIGHT - 78);
  lv_obj_set_pos(s_permissionDetailBox, 0, 34);
  lv_obj_add_flag(s_permissionDetailBox, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_set_scroll_dir(s_permissionDetailBox, LV_DIR_VER);
  lv_obj_set_scrollbar_mode(s_permissionDetailBox, LV_SCROLLBAR_MODE_OFF);

  s_permissionDetail = theme_label(s_permissionDetailBox, "");
  lv_label_set_long_mode(s_permissionDetail, LV_LABEL_LONG_WRAP);
  lv_obj_set_width(s_permissionDetail, SCREEN_WIDTH - 18);

  static const char *captions[3] = {"Y allow", "A session", "N deny"};
  for (uint8_t i = 0; i < 3; i++) {
    s_permissionButtons[i] =
        theme_button(s_permissionView, captions[i], permissionTouched, (void *)(uintptr_t)i);
    lv_obj_set_size(s_permissionButtons[i], 100, 18);
    lv_obj_set_pos(s_permissionButtons[i], 2 + i * 104, BODY_HEIGHT - 26);
  }
}

}  // namespace

// ------------------------------------------------------------------- public

void ui_init() {
  theme_init();

  lv_obj_t *screen = lv_scr_act();
  lv_obj_remove_style_all(screen);
  lv_obj_set_style_bg_color(screen, lv_color_black(), LV_PART_MAIN);
  lv_obj_set_style_bg_opa(screen, LV_OPA_COVER, LV_PART_MAIN);
  lv_obj_clear_flag(screen, LV_OBJ_FLAG_SCROLLABLE);

  lv_obj_t *statusBar = theme_bar(screen, STATUS_BAR_HEIGHT);
  lv_obj_set_pos(statusBar, 0, 0);
  s_statusLeft = theme_bar_label(statusBar, "CLAUDEDECK");
  lv_obj_align(s_statusLeft, LV_ALIGN_LEFT_MID, 0, 0);
  s_statusRight = theme_bar_label(statusBar, "");
  lv_obj_align(s_statusRight, LV_ALIGN_RIGHT_MID, 0, 0);

  s_body = theme_group(screen);
  lv_obj_set_size(s_body, SCREEN_WIDTH, BODY_HEIGHT);
  lv_obj_set_pos(s_body, 0, BODY_TOP);

  lv_obj_t *hintBar = theme_bar(screen, HINT_BAR_HEIGHT);
  lv_obj_set_pos(hintBar, 0, SCREEN_HEIGHT - HINT_BAR_HEIGHT);
  s_hint = theme_bar_label(hintBar, "");
  lv_obj_align(s_hint, LV_ALIGN_LEFT_MID, 0, 0);

  buildTerminalView(s_body);
  buildComposeView(s_body);
  buildPermissionView(s_body);
  listInit(s_menu, s_body, activateMenu);
  listInit(s_settings, s_body, activateSetting);
  listInit(s_sessions, s_body, activateSession);
  buildMenu();
  buildSettingsList();
  buildSessionsList();

  showView(VIEW_TERMINAL);

  terminal_append(STREAM_SYSTEM, "ClaudeDeck " CLAUDEDECK_VERSION);
  terminal_append(STREAM_SYSTEM, "Waiting for the hub...");
}

void ui_tick() {
  // Deferred list rebuilds run first, so a list is never rebuilt while LVGL is
  // still dispatching an event on one of its buttons.
  if (s_rebuildMenu) {
    s_rebuildMenu = false;
    buildMenu();
  }
  if (s_rebuildSettings) {
    s_rebuildSettings = false;
    buildSettingsList();
  }
  if (s_rebuildSessions) {
    s_rebuildSessions = false;
    buildSessionsList();
  }

  char key;
  // Drain the keyboard rather than reading one byte per frame, so fast typing
  // is not dropped.
  for (int i = 0; i < 8 && (key = board_keyboard_read()) != 0; i++) {
    handleKey(key);
  }

  const TrackballDelta delta = board_trackball_take();
  if (delta.dx != 0 || delta.dy != 0 || delta.clicked) handleTrackball(delta);

  const uint32_t now = millis();
  if (now - s_lastStatusAt >= 1000) {
    s_lastStatusAt = now;
    refreshStatus();
    refreshPermissionCountdown();
    if (s_toastUntil && now > s_toastUntil) {
      s_toastUntil = 0;
      s_toast[0] = '\0';
      refreshHint();
    }
  }

  terminal_refresh();
  lv_timer_handler();
}

void ui_on_link_changed() {
  refreshStatus();
  if (net_link_state() == LINK_UP) {
    ui_local_log(STREAM_SYSTEM, "connected to %s:%u", net_hub_host(),
                 (unsigned)net_hub_port());
  } else if (net_last_error()[0]) {
    ui_local_log(STREAM_ERROR, "%s", net_last_error());
  }
}

void ui_on_welcome(const char *server, const char *session) {
  fitInto(s_activeSession, sizeof(s_activeSession), session);
  ui_local_log(STREAM_SYSTEM, "hub ready (%s)", server);
  buzzer_play(BUZZ_CHIRP);
}

void ui_on_sessions(const SessionSummary *list, uint8_t count, const char *activeId) {
  s_sessionCount = count > UI_MAX_SESSIONS ? UI_MAX_SESSIONS : count;
  for (uint8_t i = 0; i < s_sessionCount; i++) s_sessionList[i] = list[i];
  fitInto(s_activeSession, sizeof(s_activeSession), activeId);
  s_rebuildSessions = true;
}

void ui_on_log(LogStream stream, const char *text, bool replay) {
  terminal_append(stream, text);
  (void)replay;
}

void ui_on_state(const DeckState &state) {
  const bool holdChanged = state.hold != s_state.hold;
  s_state = state;
  refreshStatus();
  refreshHint();
  if (holdChanged) s_rebuildMenu = true;
}

void ui_on_permission(const PermissionRequest &request) {
  s_permission = request;
  s_permissionDeadline = millis() + request.timeoutMs;
  s_permissionChoice = 0;

  char title[96];
  snprintf(title, sizeof(title), "%s: %s", request.tool, request.title);
  lv_label_set_text(s_permissionTitle, title);
  lv_label_set_text(s_permissionDetail, request.detail[0] ? request.detail : "(no detail)");
  lv_obj_scroll_to_y(s_permissionDetailBox, 0, LV_ANIM_OFF);
  highlightPermissionChoice();
  refreshPermissionCountdown();

  showView(VIEW_PERMISSION);
  // Keep nagging: this is the one thing the user must not miss.
  buzzer_repeat(BUZZ_ALERT, 6000, 5);
}

void ui_on_ask(const AskRequest &request) {
  s_ask = request;
  buzzer_play(BUZZ_CHIRP);
  openCompose(COMPOSE_ANSWER, request.title, "",
              request.placeholder[0] ? request.placeholder : "type your answer");
}

void ui_on_notify(const char *level, const char *text, const char *buzz) {
  const LogStream stream = strcmp(level, "error") == 0 ? STREAM_ERROR : STREAM_SYSTEM;
  terminal_append(stream, text);
  buzzer_play(buzzer_pattern_from_name(buzz));
  ui_toast(text);
}

void ui_on_cancel(const char *reqId) {
  if (s_permission.active && strcmp(s_permission.reqId, reqId) == 0) {
    s_permission.active = false;
    buzzer_stop_repeat();
    ui_local_log(STREAM_SYSTEM, "permission request withdrawn");
    showView(VIEW_TERMINAL);
  }
  if (s_ask.active && strcmp(s_ask.reqId, reqId) == 0) {
    s_ask.active = false;
    if (s_view == VIEW_COMPOSE && s_composeMode == COMPOSE_ANSWER) showView(VIEW_TERMINAL);
  }
}

void ui_on_clear() { terminal_clear(); }

void ui_local_log(LogStream stream, const char *fmt, ...) {
  char buffer[160];
  va_list args;
  va_start(args, fmt);
  vsnprintf(buffer, sizeof(buffer), fmt, args);
  va_end(args);
  terminal_append(stream, buffer);
}

void ui_toast(const char *text) {
  fitInto(s_toast, sizeof(s_toast), text);
  s_toastUntil = millis() + 2500;
  refreshHint();
}
