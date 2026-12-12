#include "audio_protocol.h"
#include "sticks3_controls.h"
#include "sticks3_menu.h"
#include "sticks3_speaker.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

static audio_indicator_status_t status;
static unsigned stream_requests;
static unsigned offline_toggles;
static offline_status_t storage;

audio_indicator_status_t audio_stream_indicator_status(void) { return status; }
void audio_protocol_request_stream(audio_source_t source) { assert(source == AUDIO_SOURCE_USB); stream_requests++; }
void audio_protocol_request_next_track(audio_source_t source) { (void)source; }
bool audio_stream_sticks3_next_track(void) { return false; }
bool audio_stream_sticks3_select_track(uint32_t index) { (void)index; return false; }
void audio_stream_toggle_offline(void) { offline_toggles++; }
void audio_stream_lock(void) {}
void audio_stream_unlock(void) {}
offline_status_t offline_audio_status(void) { return storage; }
bool offline_audio_track_info(uint32_t index, char name[OFFLINE_NAME_BYTES + 1], uint32_t *duration_ms)
{
    (void)index;
    (void)name;
    (void)duration_ms;
    return false;
}
bool sticks3_speaker_enabled(void) { return false; }
void sticks3_speaker_set(bool enable, unsigned volume) { (void)enable; (void)volume; }

int main(void)
{
    sticks3_audio_view_t audio = {0};
    sticks3_menu_t menu = {.waveform_speed = STICKS3_WAVE_MEDIUM};
    status = (audio_indicator_status_t){
        .source = AUDIO_SOURCE_USB,
        .connected = true,
        .stream = {.state = STREAM_PLAYING, .session = 7, .playback_requested = true},
    };

    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 100);
    assert(stream_requests == 1 && !menu.toast);
    sticks3_menu_update(&menu, &audio, 0, 200);
    assert(!menu.toast);
    status.stream.state = STREAM_PAUSED;
    sticks3_menu_update(&menu, &audio, 0, 350);
    assert(menu.toast && !strcmp(menu.toast, "已暂停"));
    sticks3_menu_update(&menu, &audio, 0, 1750);
    assert(!menu.toast);

    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 1800);
    assert(stream_requests == 2 && !menu.toast);
    status.stream.state = STREAM_BUFFERING;
    sticks3_menu_update(&menu, &audio, 0, 2000);
    assert(menu.toast && !strcmp(menu.toast, "已恢复播放"));
    sticks3_menu_update(&menu, &audio, 0, 3400);
    assert(!menu.toast);

    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 3500);
    status.stream.session++;
    status.stream.state = STREAM_PAUSED;
    sticks3_menu_update(&menu, &audio, 0, 3600);
    assert(!menu.toast);

    status.stream.state = STREAM_BUFFERING;
    status.stream.playback_requested = false;
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 3700);
    status.stream.state = STREAM_PLAYING;
    status.stream.playback_requested = true;
    sticks3_menu_update(&menu, &audio, 0, 3800);
    assert(stream_requests == 4 && !menu.toast);

    status.connected = false;
    audio.offline_mode = true;
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 3900);
    assert(offline_toggles == 1 && !menu.toast);

    audio.offline_mode = false;
    status.connected = true;
    storage = (offline_status_t){.capacity = 4 * OFFLINE_SECTOR, .used = OFFLINE_SECTOR};
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_DOUBLE, 4000);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 4050);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 4100);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 4200);
    assert(menu.page == STICKS3_MENU_STORAGE && menu.storage.capacity == storage.capacity);
    assert(menu.storage.used == OFFLINE_SECTOR && stream_requests == 4);
    storage.used *= 2;
    sticks3_menu_update(&menu, &audio, 0, 4250);
    assert(menu.storage.used == 2 * OFFLINE_SECTOR);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_DOUBLE, 4300);
    assert(menu.page == STICKS3_MENU_ROOT && menu.selected == STICKS3_ROOT_STORAGE - 1);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_DOUBLE, 4350);

    audio.offline_mode = true;
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_DOUBLE, 4400);
    for (unsigned i = 0; i < STICKS3_ROOT_STORAGE; i++)
        sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 4450 + 50 * i);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 4600);
    assert(menu.page == STICKS3_MENU_STORAGE && offline_toggles == 1);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_DOUBLE, 4700);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 4800);
    assert(menu.page == STICKS3_MENU_ROOT && menu.selected == STICKS3_ROOT_WAVEFORM);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 4900);
    assert(menu.waveform_speed == STICKS3_WAVE_FAST);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5000);
    assert(menu.waveform_speed == STICKS3_WAVE_SLOW);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5100);
    assert(menu.waveform_speed == STICKS3_WAVE_MEDIUM);

    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 5200);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 5300);
    assert(menu.selected == STICKS3_ROOT_ABOUT);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5400);
    assert(menu.page == STICKS3_MENU_ABOUT);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5500);
    assert(menu.page == STICKS3_MENU_ABOUT);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_DOUBLE, 5600);
    assert(menu.page == STICKS3_MENU_ROOT && menu.selected == STICKS3_ROOT_ABOUT);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_DOUBLE, 5700);

    audio.offline_mode = false;
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_DOUBLE, 5800);
    for (unsigned i = 0; i < STICKS3_ROOT_ABOUT - 1; i++) {
        sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 5900 + 50 * i);
    }
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 6200);
    assert(menu.page == STICKS3_MENU_ABOUT);
    assert(stream_requests == 4 && offline_toggles == 1);
    puts("sticks3_menu: playback toasts, live storage, waveform speed, and About passed");
}
