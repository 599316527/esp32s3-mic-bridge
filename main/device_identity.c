#include "device_identity.h"

#include <stdio.h>

#include "esp_mac.h"

static device_identity_t identity;

esp_err_t device_identity_init(void)
{
    uint8_t mac[6];
    const esp_err_t error = esp_read_mac(mac, ESP_MAC_WIFI_STA);
    if (error != ESP_OK) {
        return error;
    }
    snprintf(identity.serial, sizeof(identity.serial), "%02X%02X%02X%02X%02X%02X",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    const char *suffix = identity.serial + sizeof(identity.serial) - sizeof("0000");
    snprintf(identity.bluetooth_name, sizeof(identity.bluetooth_name), "MicBridge-%.4s", suffix);
    snprintf(identity.microphone_name, sizeof(identity.microphone_name), "BridgeMic-%.4s", suffix);
    snprintf(identity.speaker_name, sizeof(identity.speaker_name), "BridgeIn-%.4s", suffix);
    return ESP_OK;
}

const device_identity_t *device_identity(void)
{
    return &identity;
}
