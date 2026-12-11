#include "stream_opus.h"
#include "offline_opus.h"

#include <string.h>

static struct {
    size_t reserved;
    bool enabled;
    bool pending;
    uint32_t position;
    uint32_t skip;
    uint32_t end;
    uint32_t next;
    uint32_t ready[2];
    uint8_t packet[OFFLINE_OPUS_PACKET(2)];
} opus;

stream_result_t stream_audio_begin(stream_core_t *stream, uint32_t total, uint32_t format, bool compressed)
{
    const size_t reserved = compressed ? offline_opus_stream_reserve() : 0;
    const size_t packet = OFFLINE_OPUS_PACKET(AUDIO_FORMAT_CHANNELS(format));
    stream_core_t next = *stream;
    next.data -= opus.reserved;
    next.capacity += opus.reserved;
    if (compressed && (!offline_opus_supported() || !stream_core_valid_format(format) ||
        total <= OFFLINE_OPUS_HEADER || (total - OFFLINE_OPUS_HEADER) % packet ||
        reserved >= next.capacity || next.capacity - reserved < OFFLINE_OPUS_HEADER + packet)) {
        return STREAM_INVALID;
    }
    next.data += reserved;
    next.capacity -= reserved;
    const stream_result_t result = stream_core_begin(&next, total, format);
    if (result != STREAM_OK) return result;
    if (opus.enabled || compressed) offline_opus_wait();
    if (compressed) {
        const size_t prefill = OFFLINE_OPUS_HEADER + packet * (50u * next.prefill_seconds + 1u);
        next.prefill_bytes = prefill < next.capacity ? prefill : next.capacity;
    }
    opus.enabled = compressed;
    opus.reserved = reserved;
    opus.pending = false;
    opus.position = opus.skip = opus.end = opus.next = 0;
    opus.ready[0] = opus.ready[1] = UINT32_MAX;
    *stream = next;
    return STREAM_OK;
}

static uint32_t read32(const uint8_t *value)
{
    return (uint32_t)value[0] | (uint32_t)value[1] << 8 | (uint32_t)value[2] << 16 | (uint32_t)value[3] << 24;
}

static bool read_header(stream_core_t *stream, size_t packet, size_t frame_bytes)
{
    uint8_t header[OFFLINE_OPUS_HEADER];
    stream_core_peek(stream, 0, header, sizeof(header));
    const uint32_t skip = read32(header);
    const uint32_t frames = read32(header + 4);
    const uint64_t duration = (uint64_t)skip + frames;
    const uint32_t count = (stream->total - OFFLINE_OPUS_HEADER) / packet;
    const uint32_t rate = AUDIO_FORMAT_RATE(stream->format);
    const uint64_t end = (((uint64_t)frames * rate + 47999u) / 48000u) * frame_bytes;
    if (skip >= OFFLINE_OPUS_FRAME || !frames || (duration + OFFLINE_OPUS_FRAME - 1) / OFFLINE_OPUS_FRAME != count ||
        end > INT32_MAX) {
        stream->state = STREAM_FAILED;
        stream->error = "Audio packet rejected";
        return false;
    }
    opus.skip = skip * rate / 48000u * frame_bytes;
    opus.end = end;
    stream_core_consume(stream, sizeof(header));
    stream->played = sizeof(header);
    return true;
}

void stream_audio_render(stream_core_t *stream, uint8_t *output, size_t size)
{
    if (!opus.enabled) {
        stream_core_render(stream, output, size);
        return;
    }
    memset(output, 0, size);
    if (!stream_core_start_render(stream)) return;

    const uint32_t channels = AUDIO_FORMAT_CHANNELS(stream->format);
    const size_t packet = OFFLINE_OPUS_PACKET(channels);
    const size_t pcm_bytes = AUDIO_FORMAT_RATE(stream->format) / 50u * channels * 2u;
    if (!opus.end && !read_header(stream, packet, channels * 2u)) return;

    while (size) {
        const uint32_t offset = opus.position + opus.skip;
        const uint32_t current = offset / pcm_bytes;
        const size_t in_packet = offset % pcm_bytes;
        const unsigned slot = current & 1u;
        if (opus.pending && offline_opus_ready()) {
            opus.ready[(opus.next - 1) & 1u] = opus.next - 1;
            opus.pending = false;
        }
        if (stream->buffered < packet) {
            stream_core_underrun(stream);
            return;
        }
        if (!opus.pending && offline_opus_ready() && opus.next <= current + 1 &&
            (opus.next - current + 1) * packet <= stream->buffered) {
            const unsigned write_slot = opus.next & 1u;
            opus.ready[write_slot] = UINT32_MAX;
            stream_core_peek(stream, (opus.next - current) * packet, opus.packet, packet);
            offline_opus_decode(opus.packet, stream->format, write_slot, opus.next == 0);
            opus.next++;
            opus.pending = true;
        }
        if (opus.ready[slot] != current) return;
        size_t count = pcm_bytes - in_packet;
        if (count > size) count = size;
        if (count > opus.end - opus.position) count = opus.end - opus.position;
        memcpy(output, offline_opus_samples(slot) + in_packet, count);
        opus.position += count;
        output += count;
        size -= count;
        if (opus.position == opus.end || in_packet + count == pcm_bytes) {
            stream_core_consume(stream, packet);
            stream->played += packet;
        }
        if (opus.position == opus.end) {
            stream->played = stream->total;
            stream->state = STREAM_DONE;
            return;
        }
    }
}
