#include "stream_opus.h"
#include "offline_opus.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

static uint8_t slots[2][OFFLINE_OPUS_FRAME * 4];
static unsigned pending_slot;
static bool pending;
static unsigned resets;

bool offline_opus_supported(void) { return true; }
size_t offline_opus_stream_reserve(void) { return 64; }
bool offline_opus_ready(void) { return !pending; }
void offline_opus_wait(void) { pending = false; }
const uint8_t *offline_opus_samples(unsigned slot) { return slots[slot]; }

void offline_opus_decode(const uint8_t *packet, uint32_t format, unsigned slot, bool reset)
{
    assert(!pending);
    pending = true;
    pending_slot = slot;
    resets += reset;
    memset(slots[slot], packet[0], AUDIO_FORMAT_RATE(format) / 50 * AUDIO_FORMAT_CHANNELS(format) * 2);
}

static void write32(uint8_t *data, uint32_t value)
{
    for (unsigned i = 0; i < 4; i++) data[i] = value >> (i * 8);
}

static void opus_tick(stream_core_t *stream, uint8_t *out, size_t size)
{
    if (pending) {
        assert(pending_slot < 2);
        pending = false;
    }
    stream_audio_render(stream, out, size);
}

int main(void)
{
    static uint8_t ring[8320];
    uint8_t output[AUDIO_MAX_PACKET_BYTES];
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    const uint32_t format = AUDIO_FORMAT(48000, 2);
    const size_t packet = OFFLINE_OPUS_PACKET(2);
    uint8_t short_track[OFFLINE_OPUS_HEADER + OFFLINE_OPUS_PACKET(2) * 2];
    memset(short_track, 1, sizeof(short_track));
    write32(short_track, 312);
    write32(short_track + 4, 1300);

    assert(stream_audio_begin(&stream, sizeof(short_track), format, true) == STREAM_OK);
    assert(stream.data == ring + 64 && stream.capacity == sizeof(ring) - 64);
    assert(stream_core_append(&stream, short_track, 170, 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_INVALID);
    assert(stream_core_append(&stream, short_track + 170, sizeof(short_track) - 170, 170) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
    opus_tick(&stream, output, sizeof(output));
    assert(pending && stream.played == OFFLINE_OPUS_HEADER);
    assert(stream_core_pause(&stream) == STREAM_OK);
    opus_tick(&stream, output, sizeof(output));
    assert(output[0] == 0 && stream.state == STREAM_PAUSED);
    assert(stream_core_resume(&stream) == STREAM_OK);
    size_t samples = 0;
    for (unsigned i = 0; i < 40 && stream.state != STREAM_DONE; i++) {
        opus_tick(&stream, output, sizeof(output));
        for (unsigned j = 0; j < sizeof(output); j += 4) samples += output[j] == 1;
    }
    assert(stream.state == STREAM_DONE && stream.played == sizeof(short_track) && stream.buffered == 0);
    assert(samples == 1300 && resets == 1);

    uint8_t long_track[OFFLINE_OPUS_HEADER + OFFLINE_OPUS_PACKET(2) * 54];
    memset(long_track, 2, sizeof(long_track));
    write32(long_track, 0);
    write32(long_track + 4, OFFLINE_OPUS_FRAME * 54);
    assert(stream_audio_begin(&stream, sizeof(long_track), format, true) == STREAM_OK);
    const uint32_t prefill = stream.prefill_bytes;
    assert(prefill == OFFLINE_OPUS_HEADER + 51 * packet);
    assert(stream_core_append(&stream, long_track, prefill, 0) == STREAM_OK);
    assert(stream_audio_loaded_seconds(&stream) == 1);
    assert(stream_core_arm(&stream) == STREAM_OK);
    for (unsigned i = 0; i < 1100 && !stream.underruns; i++) {
        opus_tick(&stream, output, sizeof(output));
    }
    assert(stream.state == STREAM_BUFFERING && stream.underruns == 1 && stream.played == prefill);
    assert(stream_audio_loaded_seconds(&stream) == 1);
    assert(stream_core_append(&stream, long_track + prefill, sizeof(long_track) - prefill, prefill) == STREAM_OK);
    for (unsigned i = 0; i < 100 && stream.state != STREAM_DONE; i++) {
        opus_tick(&stream, output, sizeof(output));
    }
    assert(stream.state == STREAM_DONE && stream.played == sizeof(long_track) && stream.underruns == 1);

    write32(long_track, 312);
    write32(long_track + 4, 47999);
    assert(stream_audio_begin(&stream, prefill, format, true) == STREAM_OK);
    assert(stream_core_append(&stream, long_track, prefill - packet, 0) == STREAM_OK);
    assert(stream_audio_loaded_seconds(&stream) == 0);
    assert(stream_core_append(&stream, long_track + prefill - packet, packet, prefill - packet) == STREAM_OK);
    assert(stream_audio_loaded_seconds(&stream) == 0);
    stream_core_stop(&stream);

    assert(stream_audio_begin(&stream, sizeof(short_track), format, true) == STREAM_OK);
    short_track[0] = 0xff;
    short_track[1] = 0xff;
    assert(stream_core_append(&stream, short_track, sizeof(short_track), 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
    opus_tick(&stream, output, sizeof(output));
    assert(stream.state == STREAM_FAILED);
    assert(stream_audio_begin(&stream, sizeof(output), format, false) == STREAM_OK);
    assert(stream.data == ring && stream.capacity == sizeof(ring));
    assert(stream_core_append(&stream, short_track, sizeof(output), 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
    stream_audio_render(&stream, output, sizeof(output));
    assert(memcmp(output, short_track, sizeof(output)) == 0 && stream.state == STREAM_DONE);
    const uint32_t loaded = 147 * 48000 * 2 * 2;
    assert(stream_audio_begin(&stream, loaded + 192000, format, false) == STREAM_OK);
    stream.received = loaded;
    assert(stream_audio_loaded_seconds(&stream) == 147);
    stream_core_stop(&stream);
    assert(stream_audio_loaded_seconds(&stream) == 0);
    puts("stream_opus: loaded duration, prefill, priming, pause, underrun recovery, ring wrapping, and PCM fallback passed");
}
