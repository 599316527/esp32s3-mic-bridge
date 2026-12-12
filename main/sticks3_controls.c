#include "sticks3_controls.h"

#include <stdlib.h>

enum { DOUBLE_CLICK_MS = 300, ORIENTATION_MIN_GRAVITY = 9000, ORIENTATION_SAMPLES = 4 };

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

unsigned sticks3_buttons_update(sticks3_buttons_t *buttons, bool primary, bool side, uint32_t now)
{
    unsigned events = 0;
    const bool side_changed = debounce(&buttons->side, side);
    if (buttons->side_pending && now - buttons->side_released_ms >= DOUBLE_CLICK_MS) {
        events |= STICKS3_SIDE_SINGLE;
        buttons->side_pending = false;
    }
    if (side_changed && side) {
        buttons->side.armed = true;
        if (buttons->side_pending) {
            events |= STICKS3_SIDE_DOUBLE;
            buttons->side_pending = false;
            buttons->side_double = true;
        }
    } else if (side_changed && buttons->side.armed) {
        buttons->side_pending = !buttons->side_double;
        buttons->side_double = false;
        buttons->side_released_ms = now;
    }
    if (debounce(&buttons->primary, primary)) {
        if (!primary && buttons->primary.armed) {
            if (buttons->side_pending) {
                events |= STICKS3_SIDE_SINGLE;
                buttons->side_pending = false;
            }
            events |= STICKS3_PRIMARY;
        }
        buttons->primary.armed = primary;
    }
    return events;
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
