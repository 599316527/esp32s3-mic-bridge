#include "audio_stream.h"

#include <string.h>
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

static stream_core_t stream;
static SemaphoreHandle_t mutex;
static uint8_t usb_packets[8][AUDIO_PACKET_BYTES];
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

stream_result_t audio_stream_set_prefill_seconds(uint32_t seconds)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = stream_core_set_prefill_seconds(&stream, seconds);
    xSemaphoreGive(mutex);
    return result;
}

stream_result_t audio_stream_begin(uint32_t total)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = stream_core_begin(&stream, total);
    xSemaphoreGive(mutex);
    return result;
}

stream_result_t audio_stream_append(uint32_t session, uint32_t offset,
                                    const uint8_t *data, size_t size)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = session == stream.session ?
        stream_core_append(&stream, data, size, offset) : STREAM_CONFLICT;
    xSemaphoreGive(mutex);
    return result;
}

stream_result_t audio_stream_arm(uint32_t session)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = session == stream.session ?
        stream_core_arm(&stream) : STREAM_CONFLICT;
    xSemaphoreGive(mutex);
    return result;
}

stream_result_t audio_stream_pause(uint32_t session)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = session == stream.session ?
        stream_core_pause(&stream) : STREAM_CONFLICT;
    xSemaphoreGive(mutex);
    return result;
}

stream_result_t audio_stream_resume(uint32_t session)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = session == stream.session ?
        stream_core_resume(&stream) : STREAM_CONFLICT;
    xSemaphoreGive(mutex);
    return result;
}

stream_result_t audio_stream_stop(uint32_t session)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const stream_result_t result = session == stream.session ? STREAM_OK : STREAM_CONFLICT;
    if (result == STREAM_OK) {
        stream_core_stop(&stream);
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
    uint8_t packet[AUDIO_PACKET_BYTES];
    xSemaphoreTake(mutex, portMAX_DELAY);
    stream_core_render(&stream, packet, sizeof(packet));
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
    if (usb_packet_count > 0 && size == AUDIO_PACKET_BYTES) {
        memcpy(output, usb_packets[usb_packet_read], size);
        usb_packet_read = (usb_packet_read + 1) % 8;
        usb_packet_count--;
    }
    portEXIT_CRITICAL(&usb_queue_mux);
}

void audio_stream_fail(const char *error)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    if (stream.state == STREAM_BUFFERING || stream.state == STREAM_ARMED ||
        stream.state == STREAM_PLAYING || stream.state == STREAM_PAUSED) {
        stream.state = STREAM_FAILED;
        stream.error = error;
    }
    xSemaphoreGive(mutex);
}
