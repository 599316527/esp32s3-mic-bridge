#include "audio_stream.h"
#include "stream_opus.h"
#include "audio_protocol.h"
#include "offline_opus.h"
#include "esp_timer.h"

#include <stdatomic.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"
#include "usb_microphone.h"
#if CONFIG_MICBRIDGE_STICKS3
#include "sticks3_audio.h"
#include "sticks3_speaker.h"
#endif

static stream_core_t stream;
static audio_source_t owner;
static audio_source_t selected_source;
static audio_source_t previous_stream_source;
static atomic_uint formats[] = { AUDIO_DEFAULT_FORMAT, AUDIO_FORMAT(AUDIO_USB_SAMPLE_RATE, 2),
                                 AUDIO_FORMAT(AUDIO_USB_SAMPLE_RATE, 1), AUDIO_DEFAULT_FORMAT };
static const char *const rate_keys[] = { "ble_rate", "usb_rate" };
static nvs_handle_t rate_storage;
static bool connected[AUDIO_SOURCE_SPEAKER];
static int64_t last_usb_activity;
static bool stopped;
static bool disconnected_during_stream;
static SemaphoreHandle_t mutex;
static uint8_t usb_packets[8][AUDIO_MAX_PACKET_BYTES];
static uint8_t usb_packet_read;
static uint8_t usb_packet_write;
static uint8_t usb_packet_count;
static portMUX_TYPE usb_queue_mux = portMUX_INITIALIZER_UNLOCKED;

#if CONFIG_MICBRIDGE_STICKS3
enum { AUDIO_TICKS_PER_WAVEFORM_POINT = 4, WAVEFORM_HISTORY = STICKS3_WAVEFORM_POINTS * 4 };
static sticks3_waveform_point_t waveform[WAVEFORM_HISTORY];
static unsigned waveform_head;
static unsigned waveform_ticks;
static sticks3_waveform_point_t wave_bucket;
static audio_source_t waveform_source;

static void clear_waveform(void)
{
    memset(waveform, 0, sizeof(waveform));
    waveform_head = waveform_ticks = 0;
    wave_bucket = (sticks3_waveform_point_t){0};
}

static void record_waveform(const uint8_t *packet, size_t size)
{
    for (size_t i = 0; i < size; i += 2) {
        const int16_t sample = (int16_t)(packet[i] | ((uint16_t)packet[i + 1] << 8));
        if (sample < wave_bucket.low) wave_bucket.low = sample;
        if (sample > wave_bucket.high) wave_bucket.high = sample;
    }
    if (++waveform_ticks == AUDIO_TICKS_PER_WAVEFORM_POINT) {
        waveform[waveform_head] = wave_bucket;
        waveform_head = (waveform_head + 1) % WAVEFORM_HISTORY;
        waveform_ticks = 0;
        wave_bucket = (sticks3_waveform_point_t){0};
    }
}

void audio_stream_sticks3_view(sticks3_audio_view_t *view, sticks3_waveform_speed_t speed)
{
    audio_stream_lock();
    view->offline_mode = selected_source == AUDIO_SOURCE_OFFLINE;
    view->bluetooth = selected_source == AUDIO_SOURCE_BLE;
    if (view->offline_mode) view->offline = offline_audio_playback_status();
    view->format = audio_stream_format(selected_source);
    view->loaded_seconds = stream_audio_loaded_seconds(&stream);
    view->compressed = stream.state != STREAM_IDLE && stream_audio_is_compressed();
    static const unsigned points_per_column[] = {
        [STICKS3_WAVE_SLOW] = 4, [STICKS3_WAVE_MEDIUM] = 2, [STICKS3_WAVE_FAST] = 1,
    };
    const unsigned span = points_per_column[speed];
    unsigned cursor = (waveform_head + WAVEFORM_HISTORY - STICKS3_WAVEFORM_POINTS * span) % WAVEFORM_HISTORY;
    for (unsigned x = 0; x < STICKS3_WAVEFORM_POINTS; x++) {
        sticks3_waveform_point_t point = {0};
        for (unsigned i = 0; i < span; i++) {
            if (waveform[cursor].low < point.low) point.low = waveform[cursor].low;
            if (waveform[cursor].high > point.high) point.high = waveform[cursor].high;
            if (++cursor == WAVEFORM_HISTORY) cursor = 0;
        }
        view->waveform[x] = point;
    }
    audio_stream_unlock();
}

static bool select_sticks3_track(uint32_t index, bool next)
{
    audio_stream_lock();
    const bool selected = selected_source == AUDIO_SOURCE_OFFLINE &&
        (next ? offline_audio_next_track() : offline_audio_select_track(index));
    if (selected) clear_waveform();
    const uint32_t format = selected ? offline_audio_format() : 0;
    const bool profile_changed = selected && audio_stream_format(AUDIO_SOURCE_OFFLINE) != format;
    if (profile_changed) atomic_store(&formats[AUDIO_SOURCE_OFFLINE], format);
    audio_stream_unlock();
    if (profile_changed) usb_microphone_schedule_profile();
    return selected;
}

bool audio_stream_sticks3_select_track(uint32_t index) { return select_sticks3_track(index, false); }
bool audio_stream_sticks3_next_track(void) { return select_sticks3_track(0, true); }
#endif

static bool select_offline_format(void)
{
    const uint32_t format = offline_audio_format();
    if (!format || connected[AUDIO_SOURCE_BLE] || connected[AUDIO_SOURCE_USB] ||
        selected_source >= AUDIO_SOURCE_SPEAKER || audio_protocol_store_busy()) return false;
    stream_core_stop(&stream);
    selected_source = AUDIO_SOURCE_OFFLINE;
    atomic_store(&formats[AUDIO_SOURCE_OFFLINE], format);
    return true;
}

esp_err_t audio_stream_init(void)
{
    const size_t capacity = 4 * 1024 * 1024;
    uint8_t *data = heap_caps_malloc(capacity, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (data == NULL) {
        return ESP_ERR_NO_MEM;
    }
    mutex = xSemaphoreCreateMutex();
    if (mutex == NULL) {
        heap_caps_free(data);
        return ESP_ERR_NO_MEM;
    }
    stream_core_init(&stream, data, capacity);
    const esp_err_t error = nvs_open("micbridge", NVS_READWRITE, &rate_storage);
    if (error != ESP_OK) return error;
    for (audio_source_t source = AUDIO_SOURCE_BLE; source <= AUDIO_SOURCE_USB; source++) {
        uint32_t format;
        if (nvs_get_u32(rate_storage, rate_keys[source], &format) != ESP_OK) continue;
        if (stream_core_valid_sample_rate(format)) {
            format = AUDIO_FORMAT(format, AUDIO_FORMAT_CHANNELS(audio_stream_format(source)));
        }
        if (stream_core_valid_format(format)) atomic_store(&formats[source], format);
    }
    stream_core_set_format(&stream, audio_stream_format(selected_source));
    offline_opus_init(NULL, 0);
    offline_audio_init(offline_board_flash());
    select_offline_format();
    return ESP_OK;
}

void audio_stream_lock(void)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
}

void audio_stream_unlock(void)
{
    xSemaphoreGive(mutex);
}

bool audio_stream_prepare_store(void)
{
    if (selected_source == AUDIO_SOURCE_SPEAKER || selected_source == AUDIO_SOURCE_OFFLINE ||
        stream_core_playback_requested(&stream)) return false;
    stream_core_stop(&stream);
    return true;
}

uint32_t audio_stream_format(audio_source_t source)
{
    return atomic_load(&formats[source]);
}

static bool set_connected(audio_source_t source, bool online)
{
    if (!online) audio_protocol_store_disconnect(source);
    if (connected[source] != online) {
        connected[source] = online;
        if (!online && owner == source && stream.playback_requested &&
            (stream.state == STREAM_PLAYING || stream.state == STREAM_ARMED ||
             stream.state == STREAM_BUFFERING)) {
            disconnected_during_stream = true;
        } else if (online && source == selected_source) {
            stopped = false;
            disconnected_during_stream = false;
        }
        return !online && (source != AUDIO_SOURCE_USB || usb_microphone_rate()) && select_offline_format();
    }
    return false;
}

void audio_stream_set_connected(audio_source_t source, bool online)
{
    audio_stream_lock();
    const bool profile_changed = set_connected(source, online);
    if (source == AUDIO_SOURCE_USB && online) last_usb_activity = esp_timer_get_time();
    audio_stream_unlock();
    if (profile_changed) usb_microphone_schedule_profile();
}

void audio_stream_toggle_offline(void)
{
    audio_stream_lock();
    const bool profile_changed = select_offline_format();
    if (selected_source == AUDIO_SOURCE_OFFLINE && !connected[AUDIO_SOURCE_BLE] && !connected[AUDIO_SOURCE_USB]) {
        offline_audio_toggle();
    }
    audio_stream_unlock();
    if (profile_changed) usb_microphone_schedule_profile();
}

stream_result_t audio_stream_select_source(audio_source_t source)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    if (selected_source == AUDIO_SOURCE_SPEAKER) {
        xSemaphoreGive(mutex);
        return STREAM_CONFLICT;
    }
    const bool changed = source != selected_source;
    stream_result_t result = STREAM_CONFLICT;
    if (source == selected_source || stream.state == STREAM_IDLE ||
        stream.state == STREAM_DONE || stream.state == STREAM_FAILED) {
        result = STREAM_OK;
    } else if (source == AUDIO_SOURCE_USB && owner == AUDIO_SOURCE_BLE && !connected[AUDIO_SOURCE_BLE]) {
        stream_core_stop(&stream);
        result = STREAM_OK;
    }
    if (audio_protocol_store_busy() && changed) result = STREAM_CONFLICT;
    if (result == STREAM_OK && changed) {
        offline_audio_pause();
        selected_source = source;
        stopped = false;
        disconnected_during_stream = false;
    }
    xSemaphoreGive(mutex);
    if (changed && result == STREAM_OK) usb_microphone_schedule_profile();
    return result;
}

audio_source_t audio_stream_selected_source(void)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const audio_source_t source = selected_source;
    xSemaphoreGive(mutex);
    return source;
}

audio_source_t audio_stream_toggle_speaker(void)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    if (audio_protocol_store_busy()) {
        const audio_source_t source = selected_source;
        xSemaphoreGive(mutex);
        return source;
    }
    if (selected_source == AUDIO_SOURCE_SPEAKER) {
        selected_source = previous_stream_source;
        select_offline_format();
    } else {
        previous_stream_source = selected_source;
        offline_audio_pause();
        selected_source = AUDIO_SOURCE_SPEAKER;
        stream_core_stop(&stream);
    }
    stopped = false;
    disconnected_during_stream = false;
    const audio_source_t source = selected_source;
    xSemaphoreGive(mutex);
    usb_microphone_schedule_profile();
    return source;
}

stream_result_t audio_stream_command(audio_source_t source, uint8_t opcode, uint32_t argument)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    if (selected_source == AUDIO_SOURCE_SPEAKER || selected_source == AUDIO_SOURCE_OFFLINE ||
        audio_protocol_store_busy()) {
        xSemaphoreGive(mutex);
        return STREAM_CONFLICT;
    }
    const audio_source_t previous_source = selected_source;
    stream_result_t result = STREAM_CONFLICT;
    const uint32_t current_format = audio_stream_format(source);
    bool format_changed = false;
    if (opcode == AUDIO_COMMAND_FORMAT || opcode == AUDIO_COMMAND_SAMPLE_RATE) {
        const uint32_t format = opcode == AUDIO_COMMAND_SAMPLE_RATE && argument <= UINT16_MAX ?
            AUDIO_FORMAT(argument, AUDIO_FORMAT_CHANNELS(current_format)) : argument;
        if (!stream_core_valid_format(format) ||
            (opcode == AUDIO_COMMAND_SAMPLE_RATE && argument > UINT16_MAX)) {
            result = STREAM_INVALID;
        } else if (selected_source == source && !stream_core_playback_requested(&stream)) {
            if (format == current_format) {
                result = STREAM_OK;
            } else if (nvs_set_u32(rate_storage, rate_keys[source], format) == ESP_OK &&
                       nvs_commit(rate_storage) == ESP_OK) {
                stream_core_stop(&stream);
                stream_core_set_format(&stream, format);
                atomic_store(&formats[source], format);
                format_changed = true;
                result = STREAM_OK;
            } else {
                result = STREAM_INVALID;
            }
        }
    } else if (opcode == 6) {
        result = stream_core_set_prefill_seconds(&stream, argument);
        if (result == STREAM_OK) selected_source = source;
    } else if (opcode == 1 || opcode == AUDIO_COMMAND_BEGIN_STEREO || opcode == AUDIO_COMMAND_BEGIN_OPUS) {
        const bool compressed = opcode == AUDIO_COMMAND_BEGIN_OPUS;
        const uint32_t channels = opcode == 1 ? 1 : 2;
        if (selected_source == source && usb_microphone_source_ready(source) &&
            (compressed || AUDIO_FORMAT_CHANNELS(current_format) == channels)) {
            result = stream_audio_begin(&stream, argument, current_format, compressed);
            if (result == STREAM_OK) {
                owner = source;
                stopped = false;
                disconnected_during_stream = false;
            }
        }
    } else if (owner == source && argument == stream.session) {
        switch (opcode) {
        case 2: result = stream_core_arm(&stream); break;
        case 3:
            stream_core_stop(&stream);
            stopped = true;
            disconnected_during_stream = false;
            result = STREAM_OK;
            break;
        case 4: result = stream_core_pause(&stream); break;
        case 5: result = stream_core_resume(&stream); break;
        default: result = STREAM_INVALID; break;
        }
    }
    const bool changed = previous_source != selected_source;
    xSemaphoreGive(mutex);
    if (changed || format_changed) {
        usb_microphone_schedule_profile();
    }
    return result;
}

stream_result_t audio_stream_append(audio_source_t source, uint32_t session, uint32_t offset,
                                    const uint8_t *data, size_t size)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = selected_source < AUDIO_SOURCE_SPEAKER && !audio_protocol_store_busy() &&
        owner == source && session == stream.session ?
        stream_core_append(&stream, data, size, offset) : STREAM_CONFLICT;
    if (result != STREAM_OK && owner == source && session == stream.session &&
        (stream.state == STREAM_BUFFERING || stream.state == STREAM_ARMED ||
         stream.state == STREAM_PLAYING || stream.state == STREAM_PAUSED)) {
        stream.state = STREAM_FAILED;
        stream.error = "Audio packet rejected";
    }
    xSemaphoreGive(mutex);
    return result;
}

stream_core_t audio_stream_status(void)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_core_t status = stream;
    xSemaphoreGive(mutex);
    return status;
}

audio_indicator_status_t audio_stream_indicator_status(void)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const audio_indicator_status_t status = {
        .stream = stream,
        .source = selected_source,
        .connected = selected_source < AUDIO_SOURCE_SPEAKER && connected[selected_source],
        .stopped = stopped,
        .disconnected_during_stream = disconnected_during_stream,
        .offline_playing = selected_source == AUDIO_SOURCE_OFFLINE && offline_audio_is_playing(),
    };
    xSemaphoreGive(mutex);
    return status;
}

void audio_stream_usb(bool active)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    stream_core_usb(&stream, active);
    portENTER_CRITICAL(&usb_queue_mux);
    usb_packet_read = 0;
    usb_packet_write = 0;
    usb_packet_count = 0;
    portEXIT_CRITICAL(&usb_queue_mux);
    xSemaphoreGive(mutex);
}

void audio_stream_clock(void)
{
    uint8_t packet[AUDIO_MAX_PACKET_BYTES] = {0};
    xSemaphoreTake(mutex, portMAX_DELAY);
    bool profile_changed = false;
    if (connected[AUDIO_SOURCE_USB] && esp_timer_get_time() - last_usb_activity > 90000000) {
        profile_changed = set_connected(AUDIO_SOURCE_USB, false);
    }
    const uint32_t output_format = selected_source == AUDIO_SOURCE_OFFLINE ?
        audio_stream_format(AUDIO_SOURCE_OFFLINE) : stream.format;
    const size_t packet_bytes = AUDIO_FORMAT_RATE(output_format) * AUDIO_FORMAT_CHANNELS(output_format) * 2u / 1000u;
    if (selected_source == AUDIO_SOURCE_OFFLINE) {
        if (usb_microphone_source_ready(AUDIO_SOURCE_OFFLINE)) {
            offline_audio_render(output_format, packet, packet_bytes);
            const uint32_t next = offline_audio_format();
            if (next != output_format) {
                atomic_store(&formats[AUDIO_SOURCE_OFFLINE], next);
                profile_changed = true;
            }
        }
    } else {
        stream_audio_render(&stream, packet, packet_bytes);
    }
#if CONFIG_MICBRIDGE_STICKS3
    if (waveform_source != selected_source) {
        clear_waveform();
        waveform_source = selected_source;
    }
    if (selected_source != AUDIO_SOURCE_OFFLINE || offline_audio_is_playing()) record_waveform(packet, packet_bytes);
    sticks3_speaker_feed(packet, packet_bytes, output_format);
#endif
    if (stream.usb_active) {
        portENTER_CRITICAL(&usb_queue_mux);
        if (usb_packet_count == 8) {
            usb_packet_read = (usb_packet_read + 1) % 8;
            usb_packet_count--;
        }
        memcpy(usb_packets[usb_packet_write], packet, sizeof(packet));
        usb_packet_write = (usb_packet_write + 1) % 8;
        usb_packet_count++;
        portEXIT_CRITICAL(&usb_queue_mux);
    }
    xSemaphoreGive(mutex);
    if (profile_changed) usb_microphone_schedule_profile();
}

void audio_stream_usb_read(uint8_t *output, size_t size)
{
    memset(output, 0, size);
    portENTER_CRITICAL(&usb_queue_mux);
    if (usb_packet_count > 0) {
        memcpy(output, usb_packets[usb_packet_read], size);
        usb_packet_read = (usb_packet_read + 1) % 8;
        usb_packet_count--;
    }
    portEXIT_CRITICAL(&usb_queue_mux);
}

void audio_stream_release(audio_source_t source)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    if (owner == source) stream_core_stop(&stream);
    xSemaphoreGive(mutex);
}
