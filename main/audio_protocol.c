#include "audio_protocol.h"
#include "device_identity.h"
#include "usb_microphone.h"

#include <string.h>

#ifdef ESP_PLATFORM
#include <stdatomic.h>

static atomic_uchar stream_requests[AUDIO_SOURCE_SPEAKER];

void audio_protocol_request_stream(audio_source_t source)
{
    atomic_fetch_add(&stream_requests[source], 1);
}

uint8_t audio_protocol_stream_requests(audio_source_t source)
{
    return atomic_load(&stream_requests[source]);
}
#endif

uint32_t audio_protocol_read32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 |
           (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

bool audio_protocol_rename(const uint8_t *suffix, size_t length)
{
    const stream_core_t stream = audio_stream_status();
    if (stream.state == STREAM_ARMED || stream.state == STREAM_PLAYING ||
        (stream.state == STREAM_BUFFERING && stream.playback_requested)) return false;
    return device_name_store(suffix, length);
}

static void write32(uint8_t *p, uint32_t value)
{
    for (unsigned i = 0; i < 4; i++) p[i] = value >> (i * 8);
}

void audio_protocol_status(uint8_t value[AUDIO_STATUS_SIZE], stream_result_t result,
                           uint16_t mtu, bool ready, audio_source_t source)
{
    const stream_core_t s = audio_stream_status();
    value[0] = source == AUDIO_SOURCE_USB ? 6 : 5;
    value[1] = s.state;
    value[2] = s.usb_active;
    value[3] = result;
    write32(value + 4, s.session);
    write32(value + 8, s.total);
    write32(value + 12, s.received);
    write32(value + 16, s.played);
    write32(value + 20, s.buffered);
    write32(value + 24, s.capacity);
    write32(value + 28, s.prefill_bytes);
    write32(value + 32, s.underruns);
    const uint16_t link_parameter = source == AUDIO_SOURCE_USB ? usb_microphone_rate() : mtu;
    value[36] = link_parameter;
    value[37] = link_parameter >> 8;
    value[38] = s.state == STREAM_BUFFERING && s.underruns ? 1 :
        s.state == STREAM_FAILED && strcmp(s.error, "Audio packet rejected") == 0 ? 2 : 0;
    value[39] = ready;
}
