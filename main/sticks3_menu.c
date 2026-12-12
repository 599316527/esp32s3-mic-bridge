#include "sticks3_menu.h"

#include <stdio.h>
#include "audio_protocol.h"
#include "sticks3_speaker.h"

static void show_page(sticks3_menu_t *menu, sticks3_menu_page_t page, unsigned selected, uint32_t now)
{
    menu->page = page;
    menu->selected = selected;
    menu->selected_at = now;
    menu->track_rows = 0;
    menu->stream_toast.target = STREAM_IDLE;
}

static void select_next_audio(sticks3_menu_t *menu, const sticks3_audio_view_t *audio, uint32_t now)
{
    menu->stream_toast.target = STREAM_IDLE;
    if (audio->offline_mode) {
        menu->toast = audio_stream_sticks3_next_track() ? "已切换下一首" : "没有下一首";
    } else {
        const audio_indicator_status_t status = audio_stream_indicator_status();
        menu->toast = "没有下一首";
        if (status.connected) {
            audio_protocol_request_next_track(status.source);
            menu->toast = "下一首";
        }
    }
    menu->toast_at = now;
}

static void update_stream_toast(sticks3_menu_t *menu, uint32_t now)
{
    const stream_state_t target = menu->stream_toast.target;
    if (target == STREAM_IDLE) return;
    const audio_indicator_status_t status = audio_stream_indicator_status();
    if (!status.connected || status.source != menu->stream_toast.source ||
        status.stream.session != menu->stream_toast.session || now - menu->stream_toast.requested_at >= 3000 ||
        !stream_core_playback_requested(&status.stream)) {
        menu->stream_toast.target = STREAM_IDLE;
        return;
    }
    const bool paused = status.stream.state == STREAM_PAUSED;
    if (paused != (target == STREAM_PAUSED)) return;
    menu->toast = paused ? "已暂停" : "已恢复播放";
    menu->toast_at = now;
    menu->stream_toast.target = STREAM_IDLE;
}

static void primary_action(sticks3_menu_t *menu, const sticks3_audio_view_t *audio, uint32_t now)
{
    switch (menu->page) {
    case STICKS3_MENU_CLOSED: {
        const audio_indicator_status_t status = audio_stream_indicator_status();
        menu->stream_toast.target = STREAM_IDLE;
        if (status.connected) {
            if (stream_core_playback_requested(&status.stream)) {
                menu->stream_toast.target = status.stream.state == STREAM_PAUSED ? STREAM_PLAYING : STREAM_PAUSED;
                menu->stream_toast.source = status.source;
                menu->stream_toast.session = status.stream.session;
                menu->stream_toast.requested_at = now;
            }
            audio_protocol_request_stream(status.source);
        } else {
            audio_stream_toggle_offline();
        }
        break;
    }
    case STICKS3_MENU_ROOT: {
        menu->root_selected = menu->selected;
        const unsigned item = !audio->offline_mode && menu->selected >= STICKS3_ROOT_TRACKS ?
            menu->selected + 1 : menu->selected;
        switch (item) {
        case STICKS3_ROOT_SPEAKER: sticks3_speaker_set(!menu->speaker, menu->volume); break;
        case STICKS3_ROOT_VOLUME:
            menu->volume = (menu->volume + 1) % 3;
            sticks3_speaker_set(menu->speaker, menu->volume);
            break;
        case STICKS3_ROOT_SHAKE: menu->shake_enabled = !menu->shake_enabled; break;
        case STICKS3_ROOT_TRACKS: show_page(menu, STICKS3_MENU_TRACKS, 0, now); break;
        case STICKS3_ROOT_SCREEN_TIMEOUT:
            menu->screen_timeout = (menu->screen_timeout + 1) % STICKS3_SCREEN_TIMEOUT_COUNT;
            break;
        case STICKS3_ROOT_SHUTDOWN:
            menu->shutdown_timeout = (menu->shutdown_timeout + 1) % STICKS3_SHUTDOWN_TIMEOUT_COUNT;
            break;
        case STICKS3_ROOT_BATTERY: break;
        case STICKS3_ROOT_ORIENTATION: menu->direction_locked = !menu->direction_locked; break;
        case STICKS3_ROOT_STORAGE: show_page(menu, STICKS3_MENU_STORAGE, 0, now); break;
        case STICKS3_ROOT_WAVEFORM: menu->waveform_speed = (menu->waveform_speed + 1) % STICKS3_WAVE_SPEED_COUNT; break;
        case STICKS3_ROOT_HELP: show_page(menu, STICKS3_MENU_HELP, 0, now); break;
        case STICKS3_ROOT_ABOUT: show_page(menu, STICKS3_MENU_ABOUT, 0, now); break;
        }
        break;
    }
    case STICKS3_MENU_TRACKS:
        if (audio_stream_sticks3_select_track(menu->selected)) show_page(menu, STICKS3_MENU_CLOSED, 0, now);
        break;
    case STICKS3_MENU_STORAGE:
    case STICKS3_MENU_ABOUT:
        break;
    case STICKS3_MENU_HELP:
        menu->selected = (menu->selected + 1) % 2;
        break;
    }
}

static void load_visible_tracks(sticks3_menu_t *menu, unsigned count)
{
    const unsigned first = menu->selected - menu->selected % STICKS3_MENU_TRACK_ROWS;
    const unsigned remaining = count - first;
    const unsigned rows = remaining < STICKS3_MENU_TRACK_ROWS ? remaining : STICKS3_MENU_TRACK_ROWS;
    if (menu->track_rows == rows && menu->first_track == first) return;
    menu->first_track = first;
    menu->track_rows = rows;
    audio_stream_lock();
    for (unsigned i = 0; i < rows; i++) {
        sticks3_track_row_t *row = &menu->tracks[i];
        *row = (sticks3_track_row_t){0};
        offline_audio_track_info(first + i, row->name, &row->duration_ms);
        if (!row->name[0]) snprintf(row->name, sizeof(row->name), "音频 %u", first + i + 1);
    }
    audio_stream_unlock();
}

void sticks3_menu_update(sticks3_menu_t *menu, const sticks3_audio_view_t *audio, unsigned events, uint32_t now)
{
    menu->speaker = sticks3_speaker_enabled();
    if (menu->toast && now - menu->toast_at >= 1400) menu->toast = NULL;
    const unsigned root_rows = STICKS3_ROOT_COUNT - !audio->offline_mode;
    if (menu->page == STICKS3_MENU_TRACKS && !audio->offline_mode) show_page(menu, STICKS3_MENU_ROOT, 0, now);
    if (menu->page == STICKS3_MENU_TRACKS && menu->selected >= audio->offline.count) menu->selected = 0;
    if (menu->page == STICKS3_MENU_ROOT && menu->selected >= root_rows) menu->selected = root_rows - 1;
    if (events & STICKS3_SIDE_LONG) {
        if (menu->page == STICKS3_MENU_CLOSED) show_page(menu, STICKS3_MENU_ROOT, 0, now);
        else if (menu->page == STICKS3_MENU_ROOT) show_page(menu, STICKS3_MENU_CLOSED, 0, now);
        else show_page(menu, STICKS3_MENU_ROOT, menu->root_selected < root_rows ? menu->root_selected : 0, now);
        menu->toast = NULL;
    }
    if (events & STICKS3_SIDE_SINGLE) {
        if (menu->page == STICKS3_MENU_CLOSED) select_next_audio(menu, audio, now);
        else {
            unsigned count = 0;
            if (menu->page == STICKS3_MENU_ROOT) count = root_rows;
            if (menu->page == STICKS3_MENU_TRACKS) count = audio->offline.count;
            if (count) {
                menu->selected = (menu->selected + 1) % count;
                menu->selected_at = now;
            }
        }
    }
    if (events & STICKS3_PRIMARY) primary_action(menu, audio, now);
    update_stream_toast(menu, now);
    if ((events & STICKS3_SHAKE) && menu->shake_enabled) {
        sticks3_speaker_set(!sticks3_speaker_enabled(), menu->volume);
        menu->toast = sticks3_speaker_enabled() ? "扬声器已开启" : "扬声器已关闭";
        menu->toast_at = now;
        menu->stream_toast.target = STREAM_IDLE;
    }
    if (menu->page == STICKS3_MENU_TRACKS) load_visible_tracks(menu, audio->offline.count);
    if (menu->page == STICKS3_MENU_STORAGE) {
        audio_stream_lock();
        menu->storage = offline_audio_status();
        audio_stream_unlock();
    }
    menu->speaker = sticks3_speaker_enabled();
}
