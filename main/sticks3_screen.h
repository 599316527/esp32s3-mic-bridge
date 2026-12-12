#pragma once

#include "sticks3_audio.h"
#include "sticks3_menu.h"

enum { STICKS3_WIDTH = STICKS3_WAVEFORM_POINTS, STICKS3_HEIGHT = 135 };

typedef struct {
    char title[OFFLINE_NAME_BYTES + 1];
    uint32_t title_started_ms;
    uint32_t track_index;
    bool primary_left;
} sticks3_screen_t;

void sticks3_screen_draw(sticks3_screen_t *screen, uint16_t *pixels, const uint8_t *font,
                       const sticks3_audio_view_t *view, uint32_t now_ms);
void sticks3_screen_overlay(uint16_t *pixels, const uint8_t *font, const sticks3_audio_view_t *audio,
                           const sticks3_menu_t *menu, uint32_t now_ms);
