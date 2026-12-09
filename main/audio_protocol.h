#pragma once

#include "audio_stream.h"

#define AUDIO_STATUS_SIZE 40

uint32_t audio_protocol_read32(const uint8_t *value);
bool audio_protocol_rename(const uint8_t *suffix, size_t length);
void audio_protocol_request_restart(void);
#ifdef ESP_PLATFORM
void audio_protocol_request_stream(audio_source_t source);
uint8_t audio_protocol_stream_requests(audio_source_t source);
#endif
void audio_protocol_status(uint8_t value[AUDIO_STATUS_SIZE], stream_result_t result,
                           uint16_t mtu, bool ready, audio_source_t source);
