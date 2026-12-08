#include "device_identity.h"

#include <stdio.h>
#include <string.h>

bool device_name_valid(const uint8_t *value, size_t length)
{
    if (length == 0 || length > DEVICE_SUFFIX_MAX) return false;
    for (size_t i = 0; i < length; ++i) {
        const uint8_t c = value[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '-' || c == '_')) return false;
    }
    return true;
}

static void read_suffix(const device_identity_t *identity, char suffix[DEVICE_SUFFIX_MAX + 1])
{
    if (!device_name_load(suffix)) {
        strcpy(suffix, identity->serial + DEVICE_SERIAL_LENGTH - 4);
    }
}

void device_identity_format_names(device_identity_t *identity)
{
    char suffix[DEVICE_SUFFIX_MAX + 1];
    read_suffix(identity, suffix);
    snprintf(identity->bluetooth_name, sizeof(identity->bluetooth_name), "MicBridge-%s", suffix);
    snprintf(identity->microphone_name, sizeof(identity->microphone_name), "BridgeMic-%s", suffix);
#ifdef ESP_PLATFORM
    snprintf(identity->speaker_name, sizeof(identity->speaker_name), "BridgeIn-%s", suffix);
#endif
}

size_t device_name_info(uint8_t value[DEVICE_NAME_INFO_MAX])
{
    if (!device_name_available()) return 0;
    const device_identity_t *identity = device_identity();
    char suffix[DEVICE_SUFFIX_MAX + 1];
    read_suffix(identity, suffix);
    const size_t length = strlen(suffix);
    memcpy(value, identity->serial, DEVICE_SERIAL_LENGTH);
    memcpy(value + DEVICE_SERIAL_LENGTH, suffix, length);
    return DEVICE_SERIAL_LENGTH + length;
}
