#pragma once

#include "esp_err.h"
#include "stream_core.h"

esp_err_t audio_stream_init(void);
stream_result_t audio_stream_set_prefill_seconds(uint32_t seconds);
stream_result_t audio_stream_begin(uint32_t total);
stream_result_t audio_stream_append(uint32_t session, uint32_t offset,
                                    const uint8_t *data, size_t size);
stream_result_t audio_stream_arm(uint32_t session);
stream_result_t audio_stream_pause(uint32_t session);
stream_result_t audio_stream_resume(uint32_t session);
stream_result_t audio_stream_stop(uint32_t session);
stream_core_t audio_stream_status(void);
void audio_stream_usb(bool active);
void audio_stream_clock(void);
void audio_stream_usb_read(uint8_t *output, size_t size);
void audio_stream_fail(const char *error);
