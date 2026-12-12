#pragma once

#include "audio_stream.h"
#include "offline_audio.h"

#define AUDIO_STATUS_SIZE 40
#define AUDIO_PROFILE_SIZE 3

uint32_t audio_protocol_read32(const uint8_t *value);
bool audio_protocol_rename(const uint8_t *suffix, size_t length);
void audio_protocol_request_restart(void);
void audio_protocol_profile(uint8_t value[AUDIO_PROFILE_SIZE], audio_source_t source);
void audio_protocol_request_stream(audio_source_t source);
uint8_t audio_protocol_stream_requests(audio_source_t source);
#if CONFIG_MICBRIDGE_STICKS3
void audio_protocol_request_next_track(audio_source_t source);
uint8_t audio_protocol_next_track_requests(audio_source_t source);
#endif
bool audio_protocol_store_busy(void);
void audio_protocol_store_disconnect(audio_source_t source);
void audio_protocol_store_status(audio_source_t source, uint8_t value[OFFLINE_STATUS_SIZE]);
size_t audio_protocol_store_segments(uint16_t sector, uint8_t value[OFFLINE_SEGMENTS_SIZE]);
stream_result_t audio_protocol_store_command(audio_source_t source, const uint8_t *value, size_t size);
stream_result_t audio_protocol_store_data(audio_source_t source, uint32_t offset, const uint8_t *data, size_t size);
void audio_protocol_status(uint8_t value[AUDIO_STATUS_SIZE], stream_result_t result,
                           uint16_t mtu, bool ready, audio_source_t source);
