#pragma once

#include "esp_err.h"

typedef struct {
    char serial[13];
    char bluetooth_name[sizeof("MicBridge-0000")];
    char microphone_name[sizeof("BridgeMic-0000")];
} device_identity_t;

esp_err_t device_identity_init(void);
const device_identity_t *device_identity(void);
