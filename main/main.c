#include <inttypes.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_flash.h"
#include "esp_log.h"
#include "esp_psram.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "led_strip.h"
#include "audio_stream.h"
#include "ble_audio.h"
#include "device_identity.h"
#include "nvs_flash.h"
#include "usb_microphone.h"

static const char *TAG = "micbridge";

typedef enum { LED_RED, LED_BLUE, LED_GREEN } playback_led_t;

void app_main(void)
{
    uint32_t flash_bytes;
    ESP_ERROR_CHECK(esp_flash_get_size(NULL, &flash_bytes));
    ESP_ERROR_CHECK(device_identity_init());
    const device_identity_t *identity = device_identity();
    ESP_LOGI(TAG, "MicBridge | ESP-IDF %s", esp_get_idf_version());
    ESP_LOGI(TAG, "Serial %s | BLE %s | USB microphone %s",
             identity->serial, identity->bluetooth_name, identity->microphone_name);
    ESP_LOGI(TAG, "Flash: %" PRIu32 " MB | PSRAM: %zu MB",
             flash_bytes / (1024 * 1024), esp_psram_get_size() / (1024 * 1024));

    const led_strip_config_t strip_config = {
        .strip_gpio_num = 48,
        .max_leds = 1,
        .led_model = LED_MODEL_WS2812,
        .color_component_format = LED_STRIP_COLOR_COMPONENT_FMT_GRB,
    };
    const led_strip_rmt_config_t rmt_config = {
        .resolution_hz = 10 * 1000 * 1000,
    };
    led_strip_handle_t strip;
    ESP_ERROR_CHECK(led_strip_new_rmt_device(&strip_config, &rmt_config, &strip));
    const uint32_t brightness = 16;
    ESP_ERROR_CHECK(led_strip_set_pixel(strip, 0, brightness, 0, 0));
    ESP_ERROR_CHECK(led_strip_refresh(strip));

    ESP_ERROR_CHECK(nvs_flash_init());
    ESP_ERROR_CHECK(audio_stream_init());
    ESP_ERROR_CHECK(usb_microphone_init());
    ESP_ERROR_CHECK(ble_audio_init());
    ESP_LOGI(TAG, "USB microphone ready: 16 kHz via Bluetooth or 48 kHz via USB; PSRAM buffer: 4 MB");
    stream_state_t previous = STREAM_IDLE;
    playback_led_t previous_color = LED_RED;

    while (1) {
        const stream_core_t state = audio_stream_status();
        const bool loading = state.state == STREAM_BUFFERING &&
            (state.playback_requested ||
             (state.buffered < state.prefill_bytes && state.received < state.total));
        const playback_led_t color = state.state == STREAM_PLAYING ? LED_GREEN :
                                     loading ? LED_BLUE : LED_RED;
        if (color != previous_color) {
            ESP_ERROR_CHECK(led_strip_set_pixel(strip, 0, color == LED_RED ? brightness : 0,
                                               color == LED_GREEN ? brightness : 0,
                                               color == LED_BLUE ? brightness : 0));
            ESP_ERROR_CHECK(led_strip_refresh(strip));
            previous_color = color;
        }
        if (state.state != previous) {
            ESP_LOGI(TAG, "state=%s played=%" PRIu32 "/%" PRIu32 " underruns=%" PRIu32 " %s",
                     stream_state_name(state.state), state.played, state.total,
                     state.underruns, state.error);
            previous = state.state;
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}
