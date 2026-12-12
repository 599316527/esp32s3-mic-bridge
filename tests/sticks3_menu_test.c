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
static bool speaker_enabled;
static unsigned speaker_volume;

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
bool sticks3_speaker_enabled(void) { return speaker_enabled; }
void sticks3_speaker_set(bool enable, unsigned volume)
{
    speaker_enabled = enable;
    speaker_volume = volume;
}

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
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_LONG, 4000);
    for (unsigned i = 0; i < STICKS3_ROOT_STORAGE - 1; i++)
        sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 4050 + 15 * i);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 4200);
    assert(menu.page == STICKS3_MENU_STORAGE && menu.storage.capacity == storage.capacity);
    assert(menu.storage.used == OFFLINE_SECTOR && stream_requests == 4);
    storage.used *= 2;
    sticks3_menu_update(&menu, &audio, 0, 4250);
    assert(menu.storage.used == 2 * OFFLINE_SECTOR);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_LONG, 4300);
    assert(menu.page == STICKS3_MENU_ROOT && menu.selected == STICKS3_ROOT_STORAGE - 1);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_LONG, 4350);

    audio.offline_mode = true;
    assert(STICKS3_ROOT_SCREEN_TIMEOUT == STICKS3_ROOT_TRACKS + 1);
    sticks3_menu_t timeout = {.page = STICKS3_MENU_ROOT, .selected = STICKS3_ROOT_SCREEN_TIMEOUT};
    assert(timeout.screen_timeout == STICKS3_SCREEN_1_MINUTE);
    sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 4400);
    assert(timeout.screen_timeout == STICKS3_SCREEN_2_MINUTES);
    sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 4500);
    assert(timeout.screen_timeout == STICKS3_SCREEN_5_MINUTES);
    sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 4600);
    assert(timeout.screen_timeout == STICKS3_SCREEN_NEVER);
    sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 4700);
    assert(timeout.screen_timeout == STICKS3_SCREEN_1_MINUTE);
    timeout.selected--;
    audio.offline_mode = false;
    sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 4800);
    assert(timeout.screen_timeout == STICKS3_SCREEN_2_MINUTES);
    assert(timeout.page == STICKS3_MENU_ROOT && offline_toggles == 1);

    audio.offline_mode = true;
    timeout.selected = STICKS3_ROOT_SHUTDOWN;
    assert(timeout.shutdown_timeout == STICKS3_SHUTDOWN_NEVER);
    for (unsigned setting = STICKS3_SHUTDOWN_1_HOUR; setting < STICKS3_SHUTDOWN_TIMEOUT_COUNT; setting++) {
        sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 4900 + 100 * setting);
        assert(timeout.shutdown_timeout == setting);
    }
    sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 5300);
    assert(timeout.shutdown_timeout == STICKS3_SHUTDOWN_NEVER);
    timeout.selected = STICKS3_ROOT_SPEAKER;
    sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 5400);
    assert(timeout.page == STICKS3_MENU_ROOT && timeout.speaker && speaker_volume == 0);
    sticks3_menu_update(&timeout, &audio, STICKS3_SIDE_SINGLE, 5500);
    assert(timeout.selected == STICKS3_ROOT_VOLUME);
    sticks3_menu_update(&timeout, &audio, STICKS3_PRIMARY, 5600);
    assert(timeout.page == STICKS3_MENU_ROOT && timeout.speaker && speaker_volume == 1);

    assert(STICKS3_ROOT_STORAGE + 1 == STICKS3_ROOT_HELP);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_LONG, 4400);
    for (unsigned i = 0; i < STICKS3_ROOT_WAVEFORM; i++)
        sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 4450 + 25 * i);
    assert(menu.page == STICKS3_MENU_ROOT && menu.selected == STICKS3_ROOT_WAVEFORM);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 4900);
    assert(menu.waveform_speed == STICKS3_WAVE_FAST);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5000);
    assert(menu.waveform_speed == STICKS3_WAVE_SLOW);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5100);
    assert(menu.waveform_speed == STICKS3_WAVE_MEDIUM);

    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 5200);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5210);
    assert(menu.page == STICKS3_MENU_STORAGE);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_LONG, 5220);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 5250);
    assert(menu.selected == STICKS3_ROOT_HELP);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 5300);
    assert(menu.selected == STICKS3_ROOT_ABOUT);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5400);
    assert(menu.page == STICKS3_MENU_ABOUT);
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 5500);
    assert(menu.page == STICKS3_MENU_ABOUT);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_LONG, 5600);
    assert(menu.page == STICKS3_MENU_ROOT && menu.selected == STICKS3_ROOT_ABOUT);
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_LONG, 5700);

    audio.offline_mode = false;
    sticks3_menu_update(&menu, &audio, STICKS3_SIDE_LONG, 5800);
    for (unsigned i = 0; i < STICKS3_ROOT_ABOUT - 1; i++) {
        sticks3_menu_update(&menu, &audio, STICKS3_SIDE_SINGLE, 5900 + 25 * i);
    }
    sticks3_menu_update(&menu, &audio, STICKS3_PRIMARY, 6200);
    assert(menu.page == STICKS3_MENU_ABOUT);
    assert(stream_requests == 4 && offline_toggles == 1);

    sticks3_menu_t gesture = {.page = STICKS3_MENU_ROOT, .selected = STICKS3_ROOT_SHAKE, .volume = 2};
    assert(speaker_enabled);
    sticks3_menu_update(&gesture, &audio, STICKS3_SHAKE, 6300);
    assert(speaker_enabled && !gesture.toast);
    sticks3_menu_update(&gesture, &audio, STICKS3_PRIMARY, 6400);
    assert(gesture.shake_enabled && gesture.page == STICKS3_MENU_ROOT);
    sticks3_menu_update(&gesture, &audio, STICKS3_SHAKE, 6500);
    assert(!speaker_enabled && speaker_volume == 2 && !strcmp(gesture.toast, "扬声器已关闭"));
    sticks3_menu_update(&gesture, &audio, 0, 7900);
    assert(!gesture.toast);
    gesture.page = STICKS3_MENU_CLOSED;
    sticks3_menu_update(&gesture, &audio, STICKS3_SHAKE, 8000);
    assert(speaker_enabled && !strcmp(gesture.toast, "扬声器已开启"));
    assert(stream_requests == 4 && offline_toggles == 1);
    puts("sticks3_menu: playback toasts, settings, speaker and shake controls, storage, waveform and About passed");
}
