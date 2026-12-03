#pragma once

#include "audio_stream.h"

#define AUDIO_STATUS_SIZE 40

uint32_t audio_protocol_read32(const uint8_t *value);
void audio_protocol_status(uint8_t value[AUDIO_STATUS_SIZE], stream_result_t result,
                           uint16_t mtu, bool ready, audio_source_t source);
