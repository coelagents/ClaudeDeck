#include "buzzer.h"

#include <Arduino.h>
#include <driver/i2s.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>
#include <math.h>
#include <string.h>

#include "config.h"

namespace {

constexpr int kSampleRate = 16000;
constexpr i2s_port_t kPort = I2S_NUM_0;

/** One tone in a pattern. A zero frequency is a rest. */
struct Tone {
  uint16_t frequency;
  uint16_t durationMs;
};

constexpr Tone kBeep[] = {{1000, 70}};
constexpr Tone kChirp[] = {{1600, 35}, {0, 40}, {1600, 35}};
constexpr Tone kAlert[] = {{1200, 110}, {0, 60}, {1200, 110}, {0, 60}, {1400, 160}};
constexpr Tone kError[] = {{400, 250}};
constexpr Tone kDone[] = {{800, 90}, {0, 30}, {1200, 140}};

struct Pattern {
  const Tone *tones;
  size_t count;
};

Pattern patternFor(BuzzPattern pattern) {
  switch (pattern) {
    case BUZZ_BEEP: return {kBeep, sizeof(kBeep) / sizeof(kBeep[0])};
    case BUZZ_CHIRP: return {kChirp, sizeof(kChirp) / sizeof(kChirp[0])};
    case BUZZ_ALERT: return {kAlert, sizeof(kAlert) / sizeof(kAlert[0])};
    case BUZZ_ERROR: return {kError, sizeof(kError) / sizeof(kError[0])};
    case BUZZ_DONE: return {kDone, sizeof(kDone) / sizeof(kDone[0])};
    default: return {nullptr, 0};
  }
}

QueueHandle_t s_queue = nullptr;
bool s_muted = false;
uint8_t s_volume = 7;
bool s_ready = false;

// Repeating alert state, advanced from buzzer_tick().
BuzzPattern s_repeatPattern = BUZZ_NONE;
uint32_t s_repeatInterval = 0;
uint32_t s_repeatNextAt = 0;
uint8_t s_repeatRemaining = 0;

int16_t amplitude() {
  // Keep well below full scale: the little speaker distorts badly near it.
  return (int16_t)(1200 + (int32_t)s_volume * 1800);
}

/** Write one tone (or a rest) to the I2S driver, blocking until it is out. */
void playTone(const Tone &tone) {
  static int16_t buffer[256];
  const uint32_t totalSamples = ((uint32_t)kSampleRate * tone.durationMs) / 1000;
  const int16_t peak = amplitude();
  const float step = tone.frequency > 0
                         ? (2.0f * (float)M_PI * (float)tone.frequency) / (float)kSampleRate
                         : 0.0f;

  float phase = 0.0f;
  uint32_t written = 0;
  while (written < totalSamples) {
    const uint32_t remaining = totalSamples - written;
    const uint32_t chunk = remaining < 256 ? remaining : 256;
    for (uint32_t i = 0; i < chunk; i++) {
      if (tone.frequency == 0) {
        buffer[i] = 0;
      } else {
        buffer[i] = (int16_t)(sinf(phase) * (float)peak);
        phase += step;
        if (phase > 2.0f * (float)M_PI) phase -= 2.0f * (float)M_PI;
      }
    }
    size_t bytesWritten = 0;
    i2s_write(kPort, buffer, chunk * sizeof(int16_t), &bytesWritten, portMAX_DELAY);
    written += chunk;
  }
}

void buzzerTask(void *) {
  BuzzPattern request;
  for (;;) {
    if (xQueueReceive(s_queue, &request, portMAX_DELAY) != pdTRUE) continue;
    const Pattern pattern = patternFor(request);
    if (!pattern.tones) continue;

    i2s_start(kPort);
    for (size_t i = 0; i < pattern.count; i++) playTone(pattern.tones[i]);
    // Let the DMA buffers drain before cutting the clock, so the last tone
    // does not end in a click.
    i2s_zero_dma_buffer(kPort);
    i2s_stop(kPort);
  }
}

}  // namespace

void buzzer_init() {
  i2s_config_t config = {};
  config.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX);
  config.sample_rate = kSampleRate;
  config.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  config.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  config.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  config.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  config.dma_buf_count = 6;
  config.dma_buf_len = 256;
  config.use_apll = false;
  config.tx_desc_auto_clear = true;

  if (i2s_driver_install(kPort, &config, 0, nullptr) != ESP_OK) return;

  i2s_pin_config_t pins = {};
  pins.mck_io_num = I2S_PIN_NO_CHANGE;
  pins.bck_io_num = BOARD_I2S_BCK;
  pins.ws_io_num = BOARD_I2S_WS;
  pins.data_out_num = BOARD_I2S_DOUT;
  pins.data_in_num = I2S_PIN_NO_CHANGE;
  if (i2s_set_pin(kPort, &pins) != ESP_OK) {
    i2s_driver_uninstall(kPort);
    return;
  }
  i2s_stop(kPort);

  s_queue = xQueueCreate(4, sizeof(BuzzPattern));
  if (!s_queue) {
    i2s_driver_uninstall(kPort);
    return;
  }

  // Core 0: the UI and LVGL own core 1.
  if (xTaskCreatePinnedToCore(buzzerTask, "buzzer", 3072, nullptr, 3, nullptr, 0) != pdPASS) {
    vQueueDelete(s_queue);
    s_queue = nullptr;
    i2s_driver_uninstall(kPort);
    return;
  }
  s_ready = true;
}

void buzzer_play(BuzzPattern pattern) {
  if (!s_ready || s_muted || pattern == BUZZ_NONE) return;
  // Never block the caller: dropping a beep is better than stalling the UI.
  xQueueSend(s_queue, &pattern, 0);
}

BuzzPattern buzzer_pattern_from_name(const char *name) {
  if (!name || !*name) return BUZZ_BEEP;
  if (strcmp(name, "none") == 0) return BUZZ_NONE;
  if (strcmp(name, "beep") == 0) return BUZZ_BEEP;
  if (strcmp(name, "chirp") == 0) return BUZZ_CHIRP;
  if (strcmp(name, "alert") == 0) return BUZZ_ALERT;
  if (strcmp(name, "error") == 0) return BUZZ_ERROR;
  if (strcmp(name, "done") == 0) return BUZZ_DONE;
  return BUZZ_BEEP;
}

void buzzer_repeat(BuzzPattern pattern, uint32_t intervalMs, uint8_t maxRepeats) {
  if (s_muted || pattern == BUZZ_NONE) return;
  s_repeatPattern = pattern;
  s_repeatInterval = intervalMs;
  s_repeatRemaining = maxRepeats;
  s_repeatNextAt = millis() + intervalMs;
  buzzer_play(pattern);
}

void buzzer_stop_repeat() {
  s_repeatPattern = BUZZ_NONE;
  s_repeatRemaining = 0;
}

void buzzer_set_muted(bool muted) {
  s_muted = muted;
  if (muted) buzzer_stop_repeat();
}

bool buzzer_is_muted() { return s_muted; }

void buzzer_set_volume(uint8_t volume) { s_volume = volume > 10 ? 10 : volume; }

uint8_t buzzer_get_volume() { return s_volume; }

void buzzer_tick() {
  if (s_repeatPattern == BUZZ_NONE || s_repeatRemaining == 0) return;
  if ((int32_t)(millis() - s_repeatNextAt) < 0) return;
  s_repeatRemaining--;
  s_repeatNextAt = millis() + s_repeatInterval;
  buzzer_play(s_repeatPattern);
  if (s_repeatRemaining == 0) s_repeatPattern = BUZZ_NONE;
}
