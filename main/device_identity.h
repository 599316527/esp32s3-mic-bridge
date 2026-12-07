#pragma once

typedef struct {
    char serial[13];
    char bluetooth_name[sizeof("MicBridge-0000")];
    char microphone_name[sizeof("BridgeMic-0000")];
#ifdef ESP_PLATFORM
    char speaker_name[sizeof("BridgeIn-0000")];
#endif
} device_identity_t;

#ifdef ESP_PLATFORM
#include "esp_err.h"
esp_err_t device_identity_init(void);
#endif
const device_identity_t *device_identity(void);
