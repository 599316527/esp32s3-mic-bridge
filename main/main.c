#include <inttypes.h>
#include <stdatomic.h>
#include <stdint.h>

#include "driver/gpio.h"
#include "esp_err.h"
#include "esp_flash.h"
#include "esp_log.h"
#include "esp_psram.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "led_strip.h"
#include "audio_protocol.h"
#include "ble_audio.h"
#include "device_identity.h"
#include "nvs_flash.h"
#include "tusb.h"
#include "usb_microphone.h"

static const char *TAG = "micbridge";
static const gpio_num_t boot_button = GPIO_NUM_0;
static const uint32_t led_brightness = 16;
static atomic_bool restart_requested;

void audio_protocol_request_restart(void)
{
    atomic_store(&restart_requested, true);
}

static uint32_t status_led_color(const stream_core_t *state, bool speaker)
{
    const uint32_t red = led_brightness << 16;
    const uint32_t green = led_brightness << 8;
    const uint32_t blue = led_brightness;
    if (speaker) return (red >> 1) | blue;
    if (state->state == STREAM_PLAYING) return green;
    if (state->state == STREAM_BUFFERING) {
        if (state->playback_requested) return red | blue;
        if (state->received < state->total) return red;
    }
    return 0;
}

void app_main(void)
{
    uint32_t flash_bytes;
    ESP_ERROR_CHECK(esp_flash_get_size(NULL, &flash_bytes));
    ESP_ERROR_CHECK(nvs_flash_init());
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
    ESP_ERROR_CHECK(led_strip_clear(strip));

    const gpio_config_t button_config = {
        .pin_bit_mask = 1ULL << boot_button,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&button_config));

    ESP_ERROR_CHECK(audio_stream_init());
    ESP_ERROR_CHECK(usb_microphone_init());
    ESP_ERROR_CHECK(ble_audio_init());
    ESP_LOGI(TAG, "USB microphone ready: 16 kHz via Bluetooth or 48 kHz via USB; PSRAM buffer: 4 MB");
    stream_state_t previous = STREAM_IDLE;
    uint32_t previous_color = 0;
    bool button_sample = gpio_get_level(boot_button) == 0;
    bool button_pressed = button_sample;
    bool speaker = false;

    while (1) {
        if (atomic_load(&restart_requested)) {
            // Allow the Bluetooth or USB acknowledgement to reach the host first.
            vTaskDelay(pdMS_TO_TICKS(150));
            tud_disconnect();
            vTaskDelay(pdMS_TO_TICKS(100));
            esp_restart();
        }
        const bool pressed = gpio_get_level(boot_button) == 0;
        if (pressed == button_sample && pressed != button_pressed) {
            button_pressed = pressed;
            if (button_pressed) {
                speaker = audio_stream_toggle_speaker() == AUDIO_SOURCE_SPEAKER;
                ESP_LOGI(TAG, "Input mode: %s", speaker ? "USB speaker" : "Bluetooth/USB stream");
            }
        }
        button_sample = pressed;

        const stream_core_t state = audio_stream_status();
        const uint32_t color = status_led_color(&state, speaker);
        if (color != previous_color) {
            ESP_ERROR_CHECK(led_strip_set_pixel(strip, 0, color >> 16, (color >> 8) & 0xff,
                                               color & 0xff));
            ESP_ERROR_CHECK(led_strip_refresh(strip));
            previous_color = color;
        }
        if (state.state != previous) {
            ESP_LOGI(TAG, "state=%s played=%" PRIu32 "/%" PRIu32 " underruns=%" PRIu32 " %s",
                     stream_state_name(state.state), state.played, state.total,
                     state.underruns, state.error);
            previous = state.state;
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}
