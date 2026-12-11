#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "stream_core.h"

static void short_file_keeps_exact_samples_and_zero_pads_final_packet(void)
{
    uint8_t ring[128], packet[96];
    const uint8_t input[] = {0x00, 0x80, 0xff, 0x7f, 0x42, 0x12};
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    assert(stream_core_begin(&stream, sizeof(input), AUDIO_DEFAULT_FORMAT) == STREAM_OK);
    assert(stream_core_append(&stream, input, sizeof(input), 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
    stream_core_usb(&stream, true);
    stream_core_render(&stream, packet, sizeof(packet));
    assert(memcmp(packet, input, sizeof(input)) == 0);
    for (size_t i = sizeof(input); i < sizeof(packet); ++i) assert(packet[i] == 0);
    assert(stream.state == STREAM_DONE);
    assert(stream.played == sizeof(input));
    assert(stream.underruns == 0);
}

static void playback_advances_without_usb_capture(void)
{
    uint8_t ring[2 * AUDIO_PACKET_BYTES], packet[AUDIO_PACKET_BYTES];
    uint8_t input[sizeof(ring)];
    for (size_t i = 0; i < sizeof(input); ++i) input[i] = (uint8_t)(i + 1);
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    assert(stream_core_begin(&stream, sizeof(input), AUDIO_DEFAULT_FORMAT) == STREAM_OK);
    assert(stream_core_append(&stream, input, sizeof(input), 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
    stream_core_render(&stream, packet, sizeof(packet));
    assert(stream.state == STREAM_PLAYING);
    assert(stream.played == sizeof(packet));
    assert(memcmp(packet, input, sizeof(packet)) == 0);
    stream_core_usb(&stream, true);
    stream_core_render(&stream, packet, sizeof(packet));
    assert(memcmp(packet, input + sizeof(packet), sizeof(packet)) == 0);
}

static void streaming_across_ring_wrap_preserves_every_byte(void)
{
    static uint8_t ring[AUDIO_PREFILL_BYTES + 64];
    static uint8_t input[AUDIO_PREFILL_BYTES * 4 + 14];
    uint8_t packet[AUDIO_PACKET_BYTES];
    for (size_t i = 0; i < sizeof(input); ++i) input[i] = (uint8_t)((i * 73 + i / 251) % 256);
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    assert(stream_core_begin(&stream, sizeof(input), AUDIO_DEFAULT_FORMAT) == STREAM_OK);
    assert(stream_core_append(&stream, input, AUDIO_PREFILL_BYTES, 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
    stream_core_usb(&stream, true);
    size_t sent = AUDIO_PREFILL_BYTES, consumed = 0;
    while (stream.state != STREAM_DONE) {
        if (sent < sizeof(input) && stream.capacity - stream.buffered >= 8192) {
            const size_t count = sizeof(input) - sent < 8192 ? sizeof(input) - sent : 8192;
            assert(stream_core_append(&stream, input + sent, count, sent) == STREAM_OK);
            sent += count;
        }
        const size_t count = sizeof(input) - consumed < sizeof(packet) ?
                             sizeof(input) - consumed : sizeof(packet);
        stream_core_render(&stream, packet, sizeof(packet));
        assert(memcmp(packet, input + consumed, count) == 0);
        consumed += count;
        assert(stream.state != STREAM_FAILED);
    }
    assert(consumed == sizeof(input));
    assert(stream.underruns == 0);
}

static void underrun_pauses_until_one_second_or_remaining_audio_is_buffered(void)
{
    static uint8_t ring[AUDIO_PREFILL_BYTES];
    static const uint8_t input[AUDIO_PREFILL_BYTES] = {1, 2, 3, 4};
    uint8_t packet[AUDIO_PACKET_BYTES];
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    assert(stream_core_begin(&stream, sizeof(input) + 96, AUDIO_DEFAULT_FORMAT) == STREAM_OK);
    assert(stream_core_append(&stream, input, sizeof(input), 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
    stream_core_usb(&stream, true);
    for (size_t i = 0; i < sizeof(input) / sizeof(packet); ++i)
        stream_core_render(&stream, packet, sizeof(packet));
    stream_core_render(&stream, packet, sizeof(packet));
    assert(stream.state == STREAM_BUFFERING);
    assert(stream.underruns == 1);
    assert(stream.played == sizeof(input));
    uint8_t tail[96];
    for (size_t i = 0; i < sizeof(tail); ++i) tail[i] = (uint8_t)(i + 9);
    assert(stream_core_append(&stream, tail, sizeof(tail), sizeof(input)) == STREAM_OK);
    for (size_t i = 0; i < sizeof(tail); i += sizeof(packet)) {
        stream_core_render(&stream, packet, sizeof(packet));
        assert(memcmp(packet, tail + i, sizeof(packet)) == 0);
    }
    assert(stream.state == STREAM_DONE);
    assert(stream.underruns == 1);
}

static void invalid_chunks_cannot_replace_or_duplicate_audio(void)
{
    uint8_t ring[8];
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8};
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    assert(stream_core_begin(&stream, 3, AUDIO_DEFAULT_FORMAT) == STREAM_INVALID);
    assert(stream_core_begin(&stream, 10, AUDIO_DEFAULT_FORMAT) == STREAM_OK);
    assert(stream_core_begin(&stream, 10, AUDIO_DEFAULT_FORMAT) == STREAM_CONFLICT);
    assert(stream_core_arm(&stream) == STREAM_INVALID);
    assert(stream_core_append(&stream, input, 3, 0) == STREAM_INVALID);
    assert(stream_core_append(&stream, input, sizeof(input), 0) == STREAM_OK);
    assert(stream_core_append(&stream, input, 2, 0) == STREAM_INVALID);
    assert(stream_core_append(&stream, input, 2, 8) == STREAM_FULL);
    assert(stream.received == 8);
    stream_core_stop(&stream);
    assert(stream_core_append(&stream, input, 2, 8) == STREAM_CONFLICT);
}

static void recording_disconnect_does_not_stop_playback(void)
{
    uint8_t ring[128], packet[2];
    const uint8_t input[] = {1, 2, 3, 4};
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    assert(stream_core_begin(&stream, sizeof(input), AUDIO_DEFAULT_FORMAT) == STREAM_OK);
    assert(stream_core_append(&stream, input, sizeof(input), 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
    stream_core_usb(&stream, true);
    stream_core_render(&stream, packet, sizeof(packet));
    stream_core_usb(&stream, false);
    assert(stream.state == STREAM_PLAYING);
    stream_core_usb(&stream, true);
    stream_core_render(&stream, packet, sizeof(packet));
    assert(packet[0] == 3 && packet[1] == 4);
    assert(stream.played == sizeof(input));
}

static void usb_preloads_one_second_at_48_khz_stereo(void)
{
    static uint8_t ring[208 * 1024];
    static const uint8_t input[192000] = {1, 2};
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    assert(stream_core_begin(&stream, sizeof(ring), AUDIO_FORMAT(AUDIO_USB_SAMPLE_RATE, 2)) == STREAM_OK);
    assert(stream_core_append(&stream, input, sizeof(input) - 2, 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_INVALID);
    assert(stream_core_append(&stream, input + sizeof(input) - 2, 2, sizeof(input) - 2) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
}

static void usb_preload_is_capped_by_capacity(void)
{
    static uint8_t ring[208 * 1024];
    static const uint8_t input[sizeof(ring)] = {1, 2};
    stream_core_t stream;
    stream_core_init(&stream, ring, sizeof(ring));
    assert(stream_core_set_prefill_seconds(&stream, 3) == STREAM_OK);
    assert(stream_core_begin(&stream, sizeof(input) + 96, AUDIO_FORMAT(AUDIO_USB_SAMPLE_RATE, 2)) == STREAM_OK);
    assert(stream.prefill_bytes == sizeof(ring));
    assert(stream_core_append(&stream, input, sizeof(input), 0) == STREAM_OK);
    assert(stream_core_arm(&stream) == STREAM_OK);
}

int main(void)
{
    short_file_keeps_exact_samples_and_zero_pads_final_packet();
    playback_advances_without_usb_capture();
    streaming_across_ring_wrap_preserves_every_byte();
    underrun_pauses_until_one_second_or_remaining_audio_is_buffered();
    invalid_chunks_cannot_replace_or_duplicate_audio();
    recording_disconnect_does_not_stop_playback();
    usb_preloads_one_second_at_48_khz_stereo();
    usb_preload_is_capped_by_capacity();
    puts("stream_core: 8 scenarios passed");
}
