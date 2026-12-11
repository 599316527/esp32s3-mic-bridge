#pragma once

#include "audio_stream.h"

#ifdef ESP_PLATFORM
#include "esp_err.h"

#define USB_MIC_INTERFACE 1
#define USB_SPEAKER_CONTROL_INTERFACE 3
#define USB_SPEAKER_STREAM_INTERFACE 4
#define USB_SPEAKER_STRING 5
#define USB_SPEAKER_OUT 0x03

esp_err_t usb_microphone_init(void);
void usb_microphone_schedule_profile(void);
bool usb_speaker_audio_active(void);
#endif
uint32_t usb_microphone_rate(void);
uint8_t usb_microphone_channels(void);
audio_source_t usb_microphone_source(void);
bool usb_microphone_source_ready(audio_source_t source);
