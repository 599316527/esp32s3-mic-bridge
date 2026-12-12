#include "sticks3_controls.h"

#include <assert.h>
#include <stdio.h>

static unsigned side(sticks3_buttons_t *buttons, bool pressed, uint32_t now)
{
    assert(!sticks3_buttons_update(buttons, false, pressed, now));
    return sticks3_buttons_update(buttons, false, pressed, now + 20);
}

int main(void)
{
    sticks3_buttons_t buttons;
    sticks3_buttons_init(&buttons, false, false);
    assert(!side(&buttons, true, 20));
    assert(!side(&buttons, false, 80));
    assert(!side(&buttons, false, 360));
    assert(sticks3_buttons_update(&buttons, false, false, 400) == STICKS3_SIDE_SINGLE);
    assert(!side(&buttons, true, 420));
    assert(!side(&buttons, false, 480));
    assert(side(&buttons, true, 620) == STICKS3_SIDE_DOUBLE);
    assert(!side(&buttons, false, 660));
    assert(!side(&buttons, false, 980));
    assert(!sticks3_buttons_update(&buttons, true, false, 1000));
    assert(!sticks3_buttons_update(&buttons, true, false, 1020));
    assert(!sticks3_buttons_update(&buttons, false, false, 1060));
    assert(sticks3_buttons_update(&buttons, false, false, 1080) == STICKS3_PRIMARY);

    sticks3_orientation_t direction = {0};
    const int16_t left[] = {0, -16384, 0}, right[] = {0, 16384, 0}, vertical[] = {-16384, 0, 0};
    for (unsigned i = 0; i < 3; i++) sticks3_orientation_update(&direction, left, false);
    assert(!direction.primary_left);
    sticks3_orientation_update(&direction, left, false);
    assert(direction.primary_left);
    for (unsigned i = 0; i < 8; i++) {
        sticks3_orientation_update(&direction, right, true);
        sticks3_orientation_update(&direction, vertical, false);
    }
    assert(direction.primary_left);
    for (unsigned i = 0; i < 4; i++) sticks3_orientation_update(&direction, right, false);
    assert(!direction.primary_left);
    puts("sticks3_controls: single, double, primary, landscape and orientation lock passed");
}
