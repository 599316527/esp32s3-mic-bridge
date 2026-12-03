#pragma once

#include <stdint.h>

#include "esp_err.h"

esp_err_t usb_microphone_init(void);
uint32_t usb_microphone_rate(void);
void usb_microphone_schedule_profile(void);
