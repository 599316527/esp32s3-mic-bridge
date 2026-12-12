#include "sticks3_controls.h"

#include <stdlib.h>

enum { SIDE_LONG_PRESS_MS = 600, ORIENTATION_MIN_GRAVITY = 9000, ORIENTATION_SAMPLES = 4 };

void sticks3_buttons_init(sticks3_buttons_t *buttons, bool primary, bool side)
{
    *buttons = (sticks3_buttons_t){
        .primary = { .sampled = primary, .held = primary },
        .side = { .sampled = side, .held = side },
    };
}

static bool debounce(sticks3_key_t *key, bool pressed)
{
    const bool changed = pressed == key->sampled && pressed != key->held;
    key->sampled = pressed;
    if (changed) key->held = pressed;
    return changed;
}

unsigned sticks3_buttons_update(sticks3_buttons_t *buttons, bool primary, bool side, bool screen_off, uint32_t now)
{
    unsigned events = 0;
    const bool side_changed = debounce(&buttons->side, side);
    if (side_changed && side) {
        buttons->side.armed = true;
        buttons->side_pressed_ms = now;
    } else if (side_changed && buttons->side.armed) {
        events |= now - buttons->side_pressed_ms >= SIDE_LONG_PRESS_MS ? STICKS3_SIDE_LONG : STICKS3_SIDE_SINGLE;
        buttons->side.armed = false;
    }
    if (buttons->side.held && buttons->side.armed && now - buttons->side_pressed_ms >= SIDE_LONG_PRESS_MS) {
        events |= STICKS3_SIDE_LONG;
        buttons->side.armed = false;
    }
    if (debounce(&buttons->primary, primary)) {
        if (primary && screen_off) {
            buttons->primary.armed = false;
            return STICKS3_WAKE;
        }
        if (!primary && buttons->primary.armed) {
            events |= STICKS3_PRIMARY;
        }
        buttons->primary.armed = primary;
    }
    return events;
}

unsigned sticks3_screen_idle_update(sticks3_screen_idle_t *idle, sticks3_screen_timeout_t setting,
                                    unsigned events, uint32_t now)
{
    static const uint32_t timeout_ms[STICKS3_SCREEN_TIMEOUT_COUNT] = {
        [STICKS3_SCREEN_1_MINUTE] = 60000, [STICKS3_SCREEN_2_MINUTES] = 120000,
        [STICKS3_SCREEN_5_MINUTES] = 300000, [STICKS3_SCREEN_NEVER] = 0,
    };
    if (events) {
        if ((events & STICKS3_WAKE) || (idle->off && (events & STICKS3_PRIMARY))) events &= STICKS3_SHAKE;
        idle->last_activity_ms = now;
        idle->off = false;
    } else if (timeout_ms[setting] && now - idle->last_activity_ms >= timeout_ms[setting]) {
        idle->off = true;
    }
    return events;
}

bool sticks3_shutdown_due(sticks3_shutdown_idle_t *idle, sticks3_shutdown_timeout_t setting,
                          bool on_battery, bool active, uint32_t now)
{
    static const unsigned hours[STICKS3_SHUTDOWN_TIMEOUT_COUNT] = {
        [STICKS3_SHUTDOWN_1_HOUR] = 1, [STICKS3_SHUTDOWN_2_HOURS] = 2, [STICKS3_SHUTDOWN_5_HOURS] = 5,
    };
    const uint32_t timeout_ms = hours[setting] * 3600000u;
    if (active || !on_battery || !idle->on_battery || !timeout_ms) idle->last_activity_ms = now;
    idle->on_battery = on_battery;
    return timeout_ms && now - idle->last_activity_ms >= timeout_ms;
}

void sticks3_orientation_update(sticks3_orientation_t *direction, const int16_t xyz[3], bool locked)
{
    const int horizontal = xyz[1];
    const int gravity = abs(horizontal);
    const bool primary_left = horizontal < 0;
    if (locked || gravity < ORIENTATION_MIN_GRAVITY || gravity <= abs(xyz[0]) ||
        gravity <= abs(xyz[2]) || primary_left == direction->primary_left) {
        direction->stable_samples = 0;
    } else if (++direction->stable_samples == ORIENTATION_SAMPLES) {
        direction->primary_left = primary_left;
        direction->stable_samples = 0;
    }
}

bool sticks3_shake_update(sticks3_shake_t *shake, const int16_t xyz[3], uint32_t now)
{
    enum {
        ACCEL_SCALE = 64, SHAKE_STEP = 128, MIN_REVERSE_MS = 75, MAX_REVERSE_MS = 450,
        QUIET_MS = 400, MAX_SAMPLE_GAP_MS = 120, REQUIRED_REVERSES = 4,
    };
    const bool continuous = shake->sampled && now - shake->sampled_at <= MAX_SAMPLE_GAP_MS;
    int32_t delta[3];
    int32_t magnitude = 0;
    int32_t dot = 0;
    for (unsigned axis = 0; axis < 3; axis++) {
        delta[axis] = ((int32_t)xyz[axis] - shake->previous[axis]) / ACCEL_SCALE;
        shake->previous[axis] = xyz[axis];
        magnitude += delta[axis] * delta[axis];
        dot += delta[axis] * shake->peak[axis];
    }
    shake->sampled = true;
    shake->sampled_at = now;
    if (!continuous) {
        shake->peak_pending = false;
        shake->reversals = 0;
        return false;
    }
    if (magnitude < SHAKE_STEP * SHAKE_STEP) {
        if (now - shake->last_motion >= QUIET_MS) {
            shake->blocked = false;
            shake->peak_pending = false;
            shake->reversals = 0;
        }
        return false;
    }
    shake->last_motion = now;
    if (shake->blocked) return false;

    const uint32_t age = now - shake->peak_at;
    if (!shake->peak_pending || age > MAX_REVERSE_MS) {
        for (unsigned axis = 0; axis < 3; axis++) shake->peak[axis] = delta[axis];
        shake->peak_at = now;
        shake->peak_pending = true;
        shake->reversals = 0;
    } else if (age >= MIN_REVERSE_MS && dot <= -(SHAKE_STEP * SHAKE_STEP) / 2) {
        for (unsigned axis = 0; axis < 3; axis++) shake->peak[axis] = delta[axis];
        shake->peak_at = now;
        if (++shake->reversals == REQUIRED_REVERSES) {
            shake->blocked = true;
            shake->peak_pending = false;
            return true;
        }
    }
    return false;
}
