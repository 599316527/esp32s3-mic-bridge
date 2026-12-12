#pragma once

#include "esp_err.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

esp_err_t sticks3_speaker_start(void);
bool sticks3_speaker_enabled(void);
void sticks3_speaker_set(bool enable, unsigned volume);
void sticks3_speaker_feed(const uint8_t *packet, size_t bytes, uint32_t format);
