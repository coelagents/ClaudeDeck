/**
 * @file buzzer.h
 * The T-Deck has no piezo, so ClaudeDeck synthesises its alert tones through
 * the MAX98357A I2S amplifier. Patterns play on a background task so the UI
 * never blocks on a beep.
 */
#pragma once

#include <stdint.h>

enum BuzzPattern {
  BUZZ_NONE = 0,
  BUZZ_BEEP,   //!< one short blip: something happened
  BUZZ_CHIRP,  //!< two quick blips: gentle nudge
  BUZZ_ALERT,  //!< three urgent tones: a permission request is waiting
  BUZZ_ERROR,  //!< one low tone: something failed
  BUZZ_DONE,   //!< rising two-tone: the turn finished
};

/** Start the buzzer task and configure I2S. */
void buzzer_init();

/** Queue a pattern. Silently ignored when the buzzer is muted. */
void buzzer_play(BuzzPattern pattern);

/** Map a protocol buzz name ("alert", "done", ...) to a pattern. */
BuzzPattern buzzer_pattern_from_name(const char *name);

/**
 * Repeat a pattern every `intervalMs` until buzzer_stop_repeat(), up to
 * `maxRepeats` times. Used to keep nagging while a permission request is open.
 */
void buzzer_repeat(BuzzPattern pattern, uint32_t intervalMs, uint8_t maxRepeats);

/** Cancel any repeating pattern. */
void buzzer_stop_repeat();

/** Mute or unmute. Muting also cancels a repeat. */
void buzzer_set_muted(bool muted);

bool buzzer_is_muted();

/** Playback volume, 0-10. */
void buzzer_set_volume(uint8_t volume);

uint8_t buzzer_get_volume();

/** Drive the repeat timer. Call from the main loop. */
void buzzer_tick();
