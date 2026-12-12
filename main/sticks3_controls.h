#pragma once

#include <stdbool.h>
#include <stdint.h>

enum { STICKS3_PRIMARY = 1, STICKS3_SIDE_SINGLE = 2, STICKS3_SIDE_LONG = 4, STICKS3_WAKE = 8, STICKS3_SHAKE = 16 };
typedef enum {
    STICKS3_SCREEN_1_MINUTE, STICKS3_SCREEN_2_MINUTES, STICKS3_SCREEN_5_MINUTES,
    STICKS3_SCREEN_NEVER, STICKS3_SCREEN_TIMEOUT_COUNT,
} sticks3_screen_timeout_t;
typedef enum {
    STICKS3_SHUTDOWN_NEVER, STICKS3_SHUTDOWN_1_HOUR, STICKS3_SHUTDOWN_2_HOURS,
    STICKS3_SHUTDOWN_5_HOURS, STICKS3_SHUTDOWN_TIMEOUT_COUNT,
} sticks3_shutdown_timeout_t;
typedef struct {
    uint32_t last_activity_ms;
    bool off;
} sticks3_screen_idle_t;
typedef struct {
    uint32_t last_activity_ms;
    bool on_battery;
} sticks3_shutdown_idle_t;

typedef struct {
    bool sampled, held, armed;
} sticks3_key_t;
typedef struct {
    sticks3_key_t primary, side;
    uint32_t side_pressed_ms;
} sticks3_buttons_t;
typedef struct {
    bool primary_left;
    unsigned stable_samples;
} sticks3_orientation_t;
typedef struct {
    int16_t previous[3];
    int32_t peak[3];
    uint32_t sampled_at, peak_at, last_motion;
    unsigned reversals;
    bool sampled, peak_pending, blocked;
} sticks3_shake_t;

void sticks3_buttons_init(sticks3_buttons_t *buttons, bool primary, bool side);
unsigned sticks3_buttons_update(sticks3_buttons_t *buttons, bool primary, bool side, bool screen_off, uint32_t now);
unsigned sticks3_screen_idle_update(sticks3_screen_idle_t *idle, sticks3_screen_timeout_t setting,
                                    unsigned events, uint32_t now);
bool sticks3_shutdown_due(sticks3_shutdown_idle_t *idle, sticks3_shutdown_timeout_t setting,
                          bool on_battery, bool active, uint32_t now);
void sticks3_orientation_update(sticks3_orientation_t *direction, const int16_t xyz[3], bool locked);
bool sticks3_shake_update(sticks3_shake_t *shake, const int16_t xyz[3], uint32_t now);
