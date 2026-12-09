#include "audio_stream.h"

#include <string.h>
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "usb_microphone.h"

static stream_core_t stream;
static audio_source_t owner;
static audio_source_t selected_source;
static audio_source_t previous_stream_source;
static bool connected[AUDIO_SOURCE_SPEAKER];
static bool stopped;
static bool disconnected_during_stream;
static SemaphoreHandle_t mutex;
static uint8_t usb_packets[8][AUDIO_MAX_PACKET_BYTES];
static uint8_t usb_packet_read;
static uint8_t usb_packet_write;
static uint8_t usb_packet_count;
static portMUX_TYPE usb_queue_mux = portMUX_INITIALIZER_UNLOCKED;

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
    return ESP_OK;
}

void audio_stream_set_connected(audio_source_t source, bool online)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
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
    }
    xSemaphoreGive(mutex);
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
    if (result == STREAM_OK && changed) {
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
    if (selected_source == AUDIO_SOURCE_SPEAKER) {
        selected_source = previous_stream_source;
    } else {
        previous_stream_source = selected_source;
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
    if (selected_source == AUDIO_SOURCE_SPEAKER) {
        xSemaphoreGive(mutex);
        return STREAM_CONFLICT;
    }
    const audio_source_t previous_source = selected_source;
    stream_result_t result = STREAM_CONFLICT;
    if (opcode == 6) {
        result = stream_core_set_prefill_seconds(&stream, argument);
        if (result == STREAM_OK) selected_source = source;
    } else if (opcode == 1) {
        const uint32_t rate = source == AUDIO_SOURCE_USB ? AUDIO_USB_SAMPLE_RATE : AUDIO_SAMPLE_RATE;
        if (selected_source == source && usb_microphone_source_ready(source)) {
            result = stream_core_begin(&stream, argument, rate);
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
    if (changed) usb_microphone_schedule_profile();
    return result;
}

stream_result_t audio_stream_append(audio_source_t source, uint32_t session, uint32_t offset,
                                    const uint8_t *data, size_t size)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = selected_source != AUDIO_SOURCE_SPEAKER &&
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
        .connected = selected_source != AUDIO_SOURCE_SPEAKER && connected[selected_source],
        .stopped = stopped,
        .disconnected_during_stream = disconnected_during_stream,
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
    stream_core_render(&stream, packet, stream.sample_rate * 2u / 1000u);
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
