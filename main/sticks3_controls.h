#pragma once

#include <stdbool.h>
#include <stdint.h>

enum { STICKS3_PRIMARY = 1, STICKS3_SIDE_SINGLE = 2, STICKS3_SIDE_DOUBLE = 4 };
typedef struct {
    bool sampled, held, armed;
} sticks3_key_t;
typedef struct {
    sticks3_key_t primary, side;
    bool side_pending, side_double;
    uint32_t side_released_ms;
} sticks3_buttons_t;
typedef struct {
    bool primary_left;
    unsigned stable_samples;
} sticks3_orientation_t;

void sticks3_buttons_init(sticks3_buttons_t *buttons, bool primary, bool side);
unsigned sticks3_buttons_update(sticks3_buttons_t *buttons, bool primary, bool side, uint32_t now);
void sticks3_orientation_update(sticks3_orientation_t *direction, const int16_t xyz[3], bool locked);
