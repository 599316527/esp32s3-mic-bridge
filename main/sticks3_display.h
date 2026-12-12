#pragma once

#include "esp_err.h"
#include <stdint.h>

esp_err_t sticks3_display_start(void);
void sticks3_display_poll_buttons(uint32_t now_ms);
