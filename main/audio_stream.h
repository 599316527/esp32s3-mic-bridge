#pragma once

#include "stream_core.h"

#ifdef ESP_PLATFORM
#include "esp_err.h"
esp_err_t audio_stream_init(void);
#endif
typedef enum { AUDIO_SOURCE_BLE, AUDIO_SOURCE_USB, AUDIO_SOURCE_SPEAKER, AUDIO_SOURCE_OFFLINE } audio_source_t;
enum { AUDIO_COMMAND_SAMPLE_RATE = 7, AUDIO_COMMAND_FORMAT = 8, AUDIO_COMMAND_BEGIN_STEREO = 9,
       AUDIO_COMMAND_BEGIN_OPUS = 10 };

#ifdef ESP_PLATFORM
typedef struct {
    stream_core_t stream;
    audio_source_t source;
    bool connected;
    bool stopped;
    bool disconnected_during_stream;
    bool offline_playing;
} audio_indicator_status_t;

audio_indicator_status_t audio_stream_indicator_status(void);
#endif
void audio_stream_set_connected(audio_source_t source, bool connected);
void audio_stream_lock(void);
void audio_stream_unlock(void);
bool audio_stream_prepare_store(void);
void audio_stream_toggle_offline(void);

stream_result_t audio_stream_command(audio_source_t source, uint8_t opcode, uint32_t argument);
stream_result_t audio_stream_select_source(audio_source_t source);
audio_source_t audio_stream_selected_source(void);
uint32_t audio_stream_format(audio_source_t source);
audio_source_t audio_stream_toggle_speaker(void);
stream_result_t audio_stream_append(audio_source_t source, uint32_t session, uint32_t offset,
                                    const uint8_t *data, size_t size);
stream_core_t audio_stream_status(void);
void audio_stream_usb(bool active);
void audio_stream_clock(void);
void audio_stream_usb_read(uint8_t *output, size_t size);
void audio_stream_release(audio_source_t source);
