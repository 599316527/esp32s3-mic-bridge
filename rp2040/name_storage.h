#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "hardware/flash.h"

#define NAME_STORAGE_OFFSET (PICO_FLASH_SIZE_BYTES - 2 * FLASH_SECTOR_SIZE)

uint32_t pico_format_load(void);
bool pico_format_store(uint32_t format);
