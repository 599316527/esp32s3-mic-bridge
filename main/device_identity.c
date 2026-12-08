#include "device_identity.h"

#include <stdio.h>
#include <string.h>

#include "esp_mac.h"
#include "nvs.h"

static device_identity_t identity;
static nvs_handle_t name_storage;
static bool name_available;

esp_err_t device_identity_init(void)
{
    uint8_t mac[6];
    const esp_err_t error = esp_read_mac(mac, ESP_MAC_WIFI_STA);
    if (error != ESP_OK) {
        return error;
    }
    snprintf(identity.serial, sizeof(identity.serial), "%02X%02X%02X%02X%02X%02X",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    name_available = nvs_open("micbridge", NVS_READWRITE, &name_storage) == ESP_OK;
    device_identity_format_names(&identity);
    return ESP_OK;
}

const device_identity_t *device_identity(void)
{
    return &identity;
}

bool device_name_available(void)
{
    return name_available;
}

bool device_name_load(char suffix[DEVICE_SUFFIX_MAX + 1])
{
    size_t size = DEVICE_SUFFIX_MAX + 1;
    return name_available && nvs_get_str(name_storage, "suffix", suffix, &size) == ESP_OK &&
        device_name_valid((const uint8_t *)suffix, size - 1);
}

bool device_name_store(const uint8_t *value, size_t length)
{
    if (!name_available || !device_name_valid(value, length)) return false;
    char suffix[DEVICE_SUFFIX_MAX + 1] = {0};
    memcpy(suffix, value, length);
    return nvs_set_str(name_storage, "suffix", suffix) == ESP_OK && nvs_commit(name_storage) == ESP_OK;
}
