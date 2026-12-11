#include "stream_core.h"

#include <string.h>

void stream_core_init(stream_core_t *stream, uint8_t *data, size_t capacity)
{
    *stream = (stream_core_t){
        .data = data,
        .capacity = capacity,
        .format = AUDIO_DEFAULT_FORMAT,
        .prefill_seconds = AUDIO_MIN_PREFILL_SECONDS,
        .prefill_bytes = AUDIO_PREFILL_BYTES,
        .error = "",
    };
}

bool stream_core_valid_format(uint32_t format)
{
    const uint32_t channels = AUDIO_FORMAT_CHANNELS(format);
    return (channels == 1 || channels == 2) && stream_core_valid_sample_rate(AUDIO_FORMAT_RATE(format));
}

bool stream_core_valid_sample_rate(uint32_t rate)
{
    return rate == 16000 || rate == 24000 || rate == 32000 || rate == 48000;
}

bool stream_core_playback_requested(const stream_core_t *stream)
{
    return stream->state == STREAM_ARMED || stream->state == STREAM_PLAYING ||
        stream->state == STREAM_PAUSED ||
        (stream->state == STREAM_BUFFERING && stream->playback_requested);
}

void stream_core_set_format(stream_core_t *stream, uint32_t format)
{
    stream->format = format;
    const size_t frame_bytes = 2u * AUDIO_FORMAT_CHANNELS(format);
    const size_t prefill = AUDIO_FORMAT_RATE(format) * frame_bytes * stream->prefill_seconds;
    stream->prefill_bytes = prefill < stream->capacity ? prefill : stream->capacity;
}

stream_result_t stream_core_set_prefill_seconds(stream_core_t *stream, uint32_t seconds)
{
    if (seconds < AUDIO_MIN_PREFILL_SECONDS || seconds > AUDIO_MAX_PREFILL_SECONDS) {
        return STREAM_INVALID;
    }
    if (stream->state == STREAM_BUFFERING || stream->state == STREAM_ARMED ||
        stream->state == STREAM_PLAYING || stream->state == STREAM_PAUSED) {
        return STREAM_CONFLICT;
    }
    stream->prefill_seconds = seconds;
    stream_core_set_format(stream, stream->format);
    return STREAM_OK;
}

stream_result_t stream_core_begin(stream_core_t *stream, uint32_t total, uint32_t format)
{
    if (!stream_core_valid_format(format) || total == 0 ||
        total % (2u * AUDIO_FORMAT_CHANNELS(format)) != 0 || total > INT32_MAX) {
        return STREAM_INVALID;
    }
    if (stream->state == STREAM_PLAYING || stream->state == STREAM_ARMED ||
        stream->state == STREAM_BUFFERING || stream->state == STREAM_PAUSED) {
        return STREAM_CONFLICT;
    }
    stream->session++;
    stream_core_set_format(stream, format);
    stream->total = total;
    stream->received = stream->played = stream->underruns = 0;
    stream->head = stream->buffered = 0;
    stream->playback_requested = false;
    stream->state = STREAM_BUFFERING;
    stream->error = "";
    return STREAM_OK;
}

stream_result_t stream_core_append(stream_core_t *stream, const uint8_t *data,
                                   size_t size, uint32_t offset)
{
    if (stream->state != STREAM_BUFFERING && stream->state != STREAM_ARMED &&
        stream->state != STREAM_PLAYING && stream->state != STREAM_PAUSED) {
        return STREAM_CONFLICT;
    }
    if (offset != stream->received || size == 0 || size % 2 != 0 ||
        size > stream->total - stream->received) {
        return STREAM_INVALID;
    }
    if (size > stream->capacity - stream->buffered) {
        return STREAM_FULL;
    }
    const size_t tail = (stream->head + stream->buffered) % stream->capacity;
    const size_t first = size < stream->capacity - tail ? size : stream->capacity - tail;
    memcpy(stream->data + tail, data, first);
    memcpy(stream->data, data + first, size - first);
    stream->buffered += size;
    stream->received += size;
    return STREAM_OK;
}

stream_result_t stream_core_arm(stream_core_t *stream)
{
    if (stream->state != STREAM_BUFFERING) {
        return STREAM_CONFLICT;
    }
    const size_t remaining = stream->total - stream->played;
    const size_t required = remaining < stream->prefill_bytes ?
                            remaining : stream->prefill_bytes;
    if (stream->buffered < required) {
        return STREAM_INVALID;
    }
    stream->playback_requested = true;
    stream->state = STREAM_ARMED;
    return STREAM_OK;
}

stream_result_t stream_core_pause(stream_core_t *stream)
{
    if (!stream->playback_requested ||
        (stream->state != STREAM_BUFFERING && stream->state != STREAM_ARMED &&
         stream->state != STREAM_PLAYING)) {
        return STREAM_CONFLICT;
    }
    stream->state = STREAM_PAUSED;
    return STREAM_OK;
}

stream_result_t stream_core_resume(stream_core_t *stream)
{
    if (stream->state != STREAM_PAUSED) {
        return STREAM_CONFLICT;
    }
    const size_t remaining = stream->total - stream->played;
    const size_t required = remaining < stream->prefill_bytes ?
                            remaining : stream->prefill_bytes;
    stream->state = stream->buffered >= required ? STREAM_ARMED : STREAM_BUFFERING;
    return STREAM_OK;
}

void stream_core_usb(stream_core_t *stream, bool active)
{
    stream->usb_active = active;
}

bool stream_core_start_render(stream_core_t *stream)
{
    if (stream->state == STREAM_ARMED ||
        (stream->state == STREAM_BUFFERING && stream->playback_requested)) {
        const size_t remaining = stream->total - stream->played;
        const size_t required = remaining < stream->prefill_bytes ?
                                remaining : stream->prefill_bytes;
        if (stream->buffered < required) {
            return false;
        }
        stream->state = STREAM_PLAYING;
        stream->error = "";
    }
    return stream->state == STREAM_PLAYING;
}

void stream_core_peek(const stream_core_t *stream, size_t offset, uint8_t *output, size_t count)
{
    const size_t head = (stream->head + offset) % stream->capacity;
    const size_t first = count < stream->capacity - head ? count : stream->capacity - head;
    memcpy(output, stream->data + head, first);
    memcpy(output + first, stream->data, count - first);
}

void stream_core_consume(stream_core_t *stream, size_t count)
{
    stream->head = (stream->head + count) % stream->capacity;
    stream->buffered -= count;
}

void stream_core_underrun(stream_core_t *stream)
{
    stream->underruns++;
    stream->state = STREAM_BUFFERING;
    stream->error = "Audio buffer underrun; waiting for prebuffer";
}

void stream_core_render(stream_core_t *stream, uint8_t *output, size_t size)
{
    memset(output, 0, size);
    if (!stream_core_start_render(stream)) return;
    const size_t remaining = stream->total - stream->played;
    const size_t count = size < remaining ? size : remaining;
    if (stream->buffered < count) {
        stream_core_underrun(stream);
        return;
    }
    stream_core_peek(stream, 0, output, count);
    stream_core_consume(stream, count);
    stream->played += count;
    if (stream->played == stream->total) {
        stream->state = STREAM_DONE;
    }
}

void stream_core_stop(stream_core_t *stream)
{
    stream->state = STREAM_IDLE;
    stream->buffered = 0;
    stream->playback_requested = false;
    stream->error = "";
}

const char *stream_state_name(stream_state_t state)
{
    switch (state) {
    case STREAM_IDLE: return "idle";
    case STREAM_BUFFERING: return "buffering";
    case STREAM_ARMED: return "armed";
    case STREAM_PLAYING: return "playing";
    case STREAM_DONE: return "done";
    case STREAM_FAILED: return "failed";
    case STREAM_PAUSED: return "paused";
    }
    return "invalid";
}
