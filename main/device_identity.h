#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define DEVICE_SERIAL_LENGTH 12
#define DEVICE_SUFFIX_MAX 16
#define DEVICE_NAME_INFO_MAX (DEVICE_SERIAL_LENGTH + DEVICE_SUFFIX_MAX)

typedef struct {
    char serial[DEVICE_SERIAL_LENGTH + 1];
    char bluetooth_name[sizeof("MicBridge-") + DEVICE_SUFFIX_MAX];
    char microphone_name[sizeof("BridgeMic-") + DEVICE_SUFFIX_MAX];
#ifdef ESP_PLATFORM
    char speaker_name[sizeof("BridgeIn-") + DEVICE_SUFFIX_MAX];
#endif
} device_identity_t;

#ifdef ESP_PLATFORM
#include "esp_err.h"
esp_err_t device_identity_init(void);
#endif
const device_identity_t *device_identity(void);
void device_identity_format_names(device_identity_t *identity);
bool device_name_valid(const uint8_t *value, size_t length);
bool device_name_available(void);
bool device_name_load(char suffix[DEVICE_SUFFIX_MAX + 1]);
bool device_name_store(const uint8_t *value, size_t length);
size_t device_name_info(uint8_t value[DEVICE_NAME_INFO_MAX]);
