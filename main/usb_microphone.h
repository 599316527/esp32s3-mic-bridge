#pragma once

#include <stdint.h>

#ifdef ESP_PLATFORM
#include "esp_err.h"
esp_err_t usb_microphone_init(void);
void usb_microphone_schedule_profile(void);
#endif
uint32_t usb_microphone_rate(void);
