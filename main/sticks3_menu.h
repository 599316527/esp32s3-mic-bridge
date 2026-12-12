#pragma once

#include "audio_stream.h"
#include "sticks3_audio.h"

typedef enum { STICKS3_MENU_CLOSED, STICKS3_MENU_ROOT, STICKS3_MENU_SPEAKER,
               STICKS3_MENU_TRACKS, STICKS3_MENU_STORAGE, STICKS3_MENU_HELP, STICKS3_MENU_ABOUT } sticks3_menu_page_t;
enum { STICKS3_ROOT_SPEAKER, STICKS3_ROOT_TRACKS, STICKS3_ROOT_ORIENTATION,
       STICKS3_ROOT_STORAGE, STICKS3_ROOT_WAVEFORM, STICKS3_ROOT_HELP, STICKS3_ROOT_ABOUT, STICKS3_ROOT_COUNT };
enum { STICKS3_MENU_TRACK_ROWS = 5 };

typedef struct {
    char name[OFFLINE_NAME_BYTES + 1];
    uint32_t duration_ms;
} sticks3_track_row_t;

typedef struct {
    sticks3_menu_page_t page;
    sticks3_waveform_speed_t waveform_speed;
    unsigned selected, root_selected, volume;
    bool speaker, direction_locked;
    uint32_t selected_at, toast_at;
    const char *toast;
    struct {
        stream_state_t target;
        audio_source_t source;
        uint32_t session, requested_at;
    } stream_toast;
    uint32_t first_track, track_rows;
    sticks3_track_row_t tracks[STICKS3_MENU_TRACK_ROWS];
    offline_status_t storage;
    struct {
        const char *firmware_version, *serial;
        uint32_t flash_mib, psram_mib;
    } about;
} sticks3_menu_t;

void sticks3_menu_update(sticks3_menu_t *menu, const sticks3_audio_view_t *audio, unsigned events, uint32_t now);
