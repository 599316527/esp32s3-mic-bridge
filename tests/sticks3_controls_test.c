#include "sticks3_controls.h"

#include <assert.h>
#include <stdio.h>

static unsigned side(sticks3_buttons_t *buttons, bool pressed, uint32_t now)
{
    assert(!sticks3_buttons_update(buttons, false, pressed, false, now));
    return sticks3_buttons_update(buttons, false, pressed, false, now + 20);
}

int main(void)
{
    sticks3_buttons_t buttons;
    sticks3_buttons_init(&buttons, false, false);
    assert(!side(&buttons, true, 20));
    assert(side(&buttons, false, 80) == STICKS3_SIDE_SINGLE);
    assert(!side(&buttons, true, 120));
    assert(side(&buttons, false, 180) == STICKS3_SIDE_SINGLE);
    assert(!side(&buttons, true, 220));
    assert(!sticks3_buttons_update(&buttons, false, true, false, 839));
    assert(sticks3_buttons_update(&buttons, false, true, false, 840) == STICKS3_SIDE_LONG);
    assert(!sticks3_buttons_update(&buttons, false, true, false, 900));
    assert(!side(&buttons, false, 920));
    assert(!side(&buttons, true, 1000));
    assert(!sticks3_buttons_update(&buttons, false, false, false, 1598));
    assert(sticks3_buttons_update(&buttons, false, false, false, 1599) == STICKS3_SIDE_SINGLE);
    assert(!sticks3_buttons_update(&buttons, true, false, false, 2000));
    assert(!sticks3_buttons_update(&buttons, true, false, false, 2020));
    assert(!sticks3_buttons_update(&buttons, false, false, false, 2060));
    assert(sticks3_buttons_update(&buttons, false, false, false, 2080) == STICKS3_PRIMARY);

    sticks3_buttons_t held;
    sticks3_buttons_init(&held, false, true);
    assert(!sticks3_buttons_update(&held, false, true, false, 1000));
    assert(!side(&held, false, 1100));
    assert(!side(&held, true, UINT32_MAX - 400));
    assert(!sticks3_buttons_update(&held, false, true, false, 218));
    assert(sticks3_buttons_update(&held, false, true, false, 219) == STICKS3_SIDE_LONG);
    assert(!side(&held, false, 240));

    sticks3_screen_idle_t woken = {.off = true};
    assert(!sticks3_buttons_update(&buttons, true, false, true, 60000));
    const unsigned wake = sticks3_buttons_update(&buttons, true, false, true, 60020);
    assert(wake == STICKS3_WAKE);
    assert(sticks3_screen_idle_update(&woken, STICKS3_SCREEN_1_MINUTE, wake, 60020) == 0 && !woken.off);
    assert(!sticks3_buttons_update(&buttons, false, false, false, 60060));
    assert(!sticks3_buttons_update(&buttons, false, false, false, 60080));
    assert(!sticks3_buttons_update(&buttons, true, false, false, 60100));
    assert(!sticks3_buttons_update(&buttons, true, false, false, 60120));
    assert(!sticks3_buttons_update(&buttons, false, false, false, 60160));
    const unsigned action = sticks3_buttons_update(&buttons, false, false, false, 60180);
    assert(sticks3_screen_idle_update(&woken, STICKS3_SCREEN_1_MINUTE, action, 60180) == STICKS3_PRIMARY);

    const uint32_t timeouts[] = {60000, 120000, 300000};
    for (unsigned setting = 0; setting < STICKS3_SCREEN_NEVER; setting++) {
        sticks3_screen_idle_t idle = {.last_activity_ms = 1000};
        const uint32_t deadline = 1000 + timeouts[setting];
        assert(sticks3_screen_idle_update(&idle, setting, 0, deadline - 1) == 0 && !idle.off);
        assert(sticks3_screen_idle_update(&idle, setting, 0, deadline) == 0 && idle.off);
        assert(sticks3_screen_idle_update(&idle, setting, 0, deadline + 20) == 0 && idle.off);
        assert(sticks3_screen_idle_update(&idle, setting, STICKS3_PRIMARY, deadline + 40) == 0 && !idle.off);
        assert(sticks3_screen_idle_update(&idle, setting, STICKS3_PRIMARY, deadline + 120) == STICKS3_PRIMARY);
        assert(sticks3_screen_idle_update(&idle, setting, 0, deadline + 120 + timeouts[setting] - 1) == 0 && !idle.off);
    }
    sticks3_screen_idle_t idle = {0};
    assert(sticks3_screen_idle_update(&idle, STICKS3_SCREEN_NEVER, 0, UINT32_MAX) == 0 && !idle.off);
    idle.last_activity_ms = UINT32_MAX - 29999;
    assert(sticks3_screen_idle_update(&idle, STICKS3_SCREEN_1_MINUTE, 0, 29999) == 0 && !idle.off);
    assert(sticks3_screen_idle_update(&idle, STICKS3_SCREEN_1_MINUTE, 0, 30000) == 0 && idle.off);
    assert(sticks3_screen_idle_update(&idle, STICKS3_SCREEN_1_MINUTE, STICKS3_PRIMARY | STICKS3_SIDE_SINGLE,
                                    30020) == 0 && !idle.off);
    idle.off = true;
    assert(sticks3_screen_idle_update(&idle, STICKS3_SCREEN_1_MINUTE, STICKS3_SIDE_SINGLE, 30100) ==
           STICKS3_SIDE_SINGLE && !idle.off);

    const uint32_t hour = 3600000;
    const unsigned shutdown_hours[] = {0, 1, 2, 5};
    for (unsigned setting = STICKS3_SHUTDOWN_1_HOUR; setting < STICKS3_SHUTDOWN_TIMEOUT_COUNT; setting++) {
        sticks3_shutdown_idle_t shutdown = {0};
        const uint32_t delay = shutdown_hours[setting] * hour;
        assert(!sticks3_shutdown_due(&shutdown, setting, false, false, 6 * hour));
        assert(!sticks3_shutdown_due(&shutdown, setting, true, false, 7 * hour));
        assert(!sticks3_shutdown_due(&shutdown, setting, true, false, 7 * hour + delay - 1));
        assert(!sticks3_shutdown_due(&shutdown, setting, true, true, 7 * hour + delay));
        assert(!sticks3_shutdown_due(&shutdown, setting, true, false, 7 * hour + 2 * delay - 1));
        assert(sticks3_shutdown_due(&shutdown, setting, true, false, 7 * hour + 2 * delay));
        assert(!sticks3_shutdown_due(&shutdown, setting, false, false, 7 * hour + 2 * delay + 1));
        assert(!sticks3_shutdown_due(&shutdown, setting, true, false, 7 * hour + 3 * delay));
    }
    sticks3_shutdown_idle_t shutdown = {0};
    assert(!sticks3_shutdown_due(&shutdown, STICKS3_SHUTDOWN_NEVER, true, false, 0));
    assert(!sticks3_shutdown_due(&shutdown, STICKS3_SHUTDOWN_NEVER, true, false, 24 * hour));
    const uint32_t start = UINT32_MAX - hour / 2;
    assert(!sticks3_shutdown_due(&shutdown, STICKS3_SHUTDOWN_1_HOUR, true, true, start));
    assert(!sticks3_shutdown_due(&shutdown, STICKS3_SHUTDOWN_1_HOUR, true, false, start + hour - 1));
    assert(sticks3_shutdown_due(&shutdown, STICKS3_SHUTDOWN_1_HOUR, true, false, start + hour));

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

    sticks3_shake_t shake = {0};
    const int16_t rest[] = {0, 0, 16384}, forward[] = {12000, 0, 16384};
    assert(!sticks3_shake_update(&shake, rest, 0));
    assert(!sticks3_shake_update(&shake, forward, 33));
    assert(!sticks3_shake_update(&shake, rest, 66));
    assert(!sticks3_shake_update(&shake, rest, 99));
    shake = (sticks3_shake_t){0};
    assert(!sticks3_shake_update(&shake, rest, 0));
    assert(!sticks3_shake_update(&shake, forward, 33));
    assert(!sticks3_shake_update(&shake, forward, 66));
    assert(!sticks3_shake_update(&shake, forward, 99));
    assert(!sticks3_shake_update(&shake, rest, 132));
    shake = (sticks3_shake_t){0};
    assert(!sticks3_shake_update(&shake, rest, 0));
    for (unsigned frame = 1; frame <= 24; frame++) {
        const bool triggered = sticks3_shake_update(&shake, ((frame - 1) / 3) % 2 ? rest : forward, frame * 33);
        assert(triggered == (frame == 13));
    }
    for (unsigned frame = 25; frame <= 38; frame++) {
        assert(!sticks3_shake_update(&shake, rest, frame * 33));
    }
    for (unsigned frame = 39; frame <= 51; frame++) {
        const bool triggered = sticks3_shake_update(&shake, ((frame - 39) / 3) % 2 ? rest : forward, frame * 33);
        assert(triggered == (frame == 51));
    }
    shake = (sticks3_shake_t){0};
    assert(!sticks3_shake_update(&shake, rest, 0));
    for (unsigned frame = 1; frame <= 7; frame++) {
        assert(!sticks3_shake_update(&shake, ((frame - 1) / 3) % 2 ? rest : forward, frame * 33));
    }
    assert(!sticks3_shake_update(&shake, rest, 600));
    for (unsigned frame = 1; frame <= 13; frame++) {
        const bool triggered = sticks3_shake_update(&shake, ((frame - 1) / 3) % 2 ? rest : forward, 600 + frame * 33);
        assert(triggered == (frame == 13));
    }
    shake = (sticks3_shake_t){0};
    for (unsigned frame = 0; frame <= 90; frame++) {
        assert(!sticks3_shake_update(&shake, (frame / 18) % 2 ? forward : rest, frame * 33));
    }
    idle.off = true;
    assert(sticks3_screen_idle_update(&idle, STICKS3_SCREEN_1_MINUTE, STICKS3_SHAKE, 30200) == STICKS3_SHAKE);
    assert(!idle.off);
    puts("sticks3_controls: buttons, screen timeout, shutdown, orientation and shake detection passed");
}
