#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define AUDIO_SAMPLE_RATE 16000u
#define AUDIO_USB_SAMPLE_RATE 48000u
#define AUDIO_BYTES_PER_SECOND (AUDIO_SAMPLE_RATE * 2u)
#define AUDIO_PACKET_BYTES (AUDIO_BYTES_PER_SECOND / 1000u)
#define AUDIO_MAX_PACKET_BYTES (AUDIO_USB_SAMPLE_RATE * 2u / 1000u)
#define AUDIO_MIN_PREFILL_SECONDS 3u
#define AUDIO_MAX_PREFILL_SECONDS 30u
#define AUDIO_PREFILL_BYTES (AUDIO_BYTES_PER_SECOND * AUDIO_MIN_PREFILL_SECONDS)

typedef enum {
    STREAM_IDLE, STREAM_BUFFERING, STREAM_ARMED, STREAM_PLAYING,
    STREAM_DONE, STREAM_FAILED, STREAM_PAUSED,
} stream_state_t;

typedef enum {
    STREAM_OK, STREAM_INVALID, STREAM_CONFLICT, STREAM_FULL,
} stream_result_t;

typedef struct {
    uint8_t *data;
    size_t capacity;
    uint32_t sample_rate;
    uint32_t prefill_seconds;
    size_t prefill_bytes;
    size_t head;
    size_t buffered;
    uint32_t session;
    uint32_t total;
    uint32_t received;
    uint32_t played;
    uint32_t underruns;
    bool usb_active;
    bool playback_requested;
    stream_state_t state;
    const char *error;
} stream_core_t;

void stream_core_init(stream_core_t *stream, uint8_t *data, size_t capacity);
stream_result_t stream_core_set_prefill_seconds(stream_core_t *stream, uint32_t seconds);
stream_result_t stream_core_begin(stream_core_t *stream, uint32_t total, uint32_t sample_rate);
stream_result_t stream_core_append(stream_core_t *stream, const uint8_t *data,
                                   size_t size, uint32_t offset);
stream_result_t stream_core_arm(stream_core_t *stream);
stream_result_t stream_core_pause(stream_core_t *stream);
stream_result_t stream_core_resume(stream_core_t *stream);
void stream_core_usb(stream_core_t *stream, bool active);
void stream_core_render(stream_core_t *stream, uint8_t *output, size_t size);
void stream_core_stop(stream_core_t *stream);
const char *stream_state_name(stream_state_t state);
