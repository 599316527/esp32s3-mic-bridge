#pragma once

#include "stream_core.h"

stream_result_t stream_audio_begin(stream_core_t *stream, uint32_t total, uint32_t format, bool compressed);
bool stream_audio_is_compressed(void);
uint32_t stream_audio_loaded_seconds(const stream_core_t *stream);
void stream_audio_render(stream_core_t *stream, uint8_t *output, size_t size);
