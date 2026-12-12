#pragma once

#include "offline_audio.h"

enum { STICKS3_WAVEFORM_POINTS = 240 };
typedef enum { STICKS3_WAVE_SLOW, STICKS3_WAVE_MEDIUM, STICKS3_WAVE_FAST,
               STICKS3_WAVE_SPEED_COUNT } sticks3_waveform_speed_t;

typedef struct {
    int16_t low;
    int16_t high;
} sticks3_waveform_point_t;

typedef struct {
    offline_playback_status_t offline;
    uint32_t format;
    uint32_t loaded_seconds;
    bool offline_mode;
    bool bluetooth;
    bool compressed;
    sticks3_waveform_point_t waveform[STICKS3_WAVEFORM_POINTS];
} sticks3_audio_view_t;

void audio_stream_sticks3_view(sticks3_audio_view_t *view, sticks3_waveform_speed_t speed);
bool audio_stream_sticks3_select_track(uint32_t index);
bool audio_stream_sticks3_next_track(void);
