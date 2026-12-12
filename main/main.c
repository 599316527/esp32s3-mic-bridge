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
#if CONFIG_MICBRIDGE_STICKS3
#include "sticks3_display.h"
#endif

static const char *TAG = "micbridge";
#if CONFIG_MICBRIDGE_STICKS3
static const gpio_num_t playback_button = GPIO_NUM_11;
static const bool sticks3 = true;
#else
static const gpio_num_t playback_button = GPIO_NUM_0;
static const bool sticks3 = false;
#endif
static atomic_bool restart_requested;

enum { LED_DIM = 4, LED_BRIGHT = 8, BOOT_HOLD_MS = 1000 };
typedef enum { LED_OFF, LED_CONNECTED, LED_STREAMING, LED_LINK_LOST,
               LED_SPEAKER, LED_SPEAKER_AUDIO, LED_OFFLINE_PLAYING } led_mode_t;

void audio_protocol_request_restart(void)
{
    atomic_store(&restart_requested, true);
}

static led_mode_t status_led_mode(const audio_indicator_status_t *status)
{
    if (status->source == AUDIO_SOURCE_SPEAKER) {
        return usb_speaker_audio_active() ? LED_SPEAKER_AUDIO : LED_SPEAKER;
    }
    if (status->offline_playing) return LED_OFFLINE_PLAYING;
    if (status->disconnected_during_stream) return LED_LINK_LOST;
    const stream_core_t *stream = &status->stream;
    if (!status->connected || status->stopped || stream->state == STREAM_DONE) return LED_OFF;
    if (stream->playback_requested && (stream->state == STREAM_PLAYING ||
        stream->state == STREAM_ARMED || stream->state == STREAM_BUFFERING)) return LED_STREAMING;
    return LED_CONNECTED;
}

static uint32_t purple(uint32_t brightness)
{
    return ((brightness / 2) << 16) | brightness;
}

static uint32_t breathing_level(uint32_t elapsed_ms)
{
    const uint32_t phase = elapsed_ms % 3500;
    if (phase >= 3000) return 0;
    if (phase >= 1000 && phase < 2000) return LED_BRIGHT;
    const uint32_t fade = phase < 1000 ? phase : 3000 - phase;
    return 1 + (LED_BRIGHT - 1) * fade / 1000;
}

static uint32_t status_led_color(led_mode_t mode, uint32_t elapsed_ms)
{
    switch (mode) {
    case LED_CONNECTED: return LED_DIM << 8;
    case LED_SPEAKER: return purple(LED_DIM);
    case LED_SPEAKER_AUDIO: return purple(breathing_level(elapsed_ms));
    case LED_STREAMING: return breathing_level(elapsed_ms) << 8;
    case LED_OFFLINE_PLAYING: return breathing_level(elapsed_ms) * 0x010100u;
    case LED_LINK_LOST: {
        const uint32_t phase = elapsed_ms % 2500;
        if (phase >= 2000) return 0;
        const uint32_t edge = phase < 1000 ? phase : 2000 - phase;
        const uint32_t level = edge < 250 ? 1 + (LED_BRIGHT - 1) * edge / 250 : LED_BRIGHT;
        return level << 16;
    }
    case LED_OFF: return 0;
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

    led_strip_handle_t strip = NULL;
    if (!sticks3) {
        const led_strip_config_t strip_config = {
            .strip_gpio_num = 48,
            .max_leds = 1,
            .led_model = LED_MODEL_WS2812,
            .color_component_format = LED_STRIP_COLOR_COMPONENT_FMT_GRB,
        };
        const led_strip_rmt_config_t rmt_config = {
            .resolution_hz = 10 * 1000 * 1000,
        };
        ESP_ERROR_CHECK(led_strip_new_rmt_device(&strip_config, &rmt_config, &strip));
        ESP_ERROR_CHECK(led_strip_clear(strip));
    }

    const gpio_config_t button_config = {
        .pin_bit_mask = (1ULL << playback_button) | (sticks3 ? 1ULL << GPIO_NUM_12 : 0),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&button_config));

    ESP_ERROR_CHECK(audio_stream_init());
    ESP_ERROR_CHECK(usb_microphone_init());
    ESP_ERROR_CHECK(ble_audio_init());
#if CONFIG_MICBRIDGE_STICKS3
    ESP_ERROR_CHECK(sticks3_display_start());
#endif
    ESP_LOGI(TAG, "USB microphone ready: 16 kHz via Bluetooth or 48 kHz via USB; PSRAM buffer: 4 MB");
    stream_state_t previous = STREAM_IDLE;
    uint32_t previous_color = 0;
    bool button_sample = gpio_get_level(playback_button) == 0;
    bool button_pressed = button_sample;
    int64_t pressed_at = -1;
    int64_t show_white_until = 0;
    int64_t speaker_flash_at = -900;
    int64_t mode_started_at = 0;
    led_mode_t mode = LED_OFF;

    while (1) {
        if (atomic_load(&restart_requested)) {
            // Allow the Bluetooth or USB acknowledgement to reach the host first.
            vTaskDelay(pdMS_TO_TICKS(150));
            tud_disconnect();
            vTaskDelay(pdMS_TO_TICKS(100));
            esp_restart();
        }
        const int64_t now = esp_timer_get_time() / 1000;
#if CONFIG_MICBRIDGE_STICKS3
        sticks3_display_poll_buttons(now);
#endif
        const bool pressed = gpio_get_level(playback_button) == 0;
        bool playback_press = false;
        if (pressed == button_sample && pressed != button_pressed) {
            button_pressed = pressed;
            if (pressed) {
                pressed_at = now;
            } else {
                playback_press = pressed_at >= 0;
                pressed_at = -1;
            }
        }
        button_sample = pressed;
        if (!sticks3 && pressed && pressed_at >= 0 && now - pressed_at >= BOOT_HOLD_MS) {
            pressed_at = -1;
            show_white_until = 0;
            const bool speaker = audio_stream_toggle_speaker() == AUDIO_SOURCE_SPEAKER;
            if (speaker) speaker_flash_at = now;
            ESP_LOGI(TAG, "Input mode: %s", speaker ? "USB speaker" : "Bluetooth/USB stream");
        }

        const audio_indicator_status_t status = audio_stream_indicator_status();
        const stream_core_t state = status.stream;
        if (!sticks3 && playback_press && status.connected) {
            audio_protocol_request_stream(status.source);
            show_white_until = now + 1000;
        } else if (!sticks3 && playback_press) {
            audio_stream_toggle_offline();
        }
        const led_mode_t next_mode = status_led_mode(&status);
        if (mode != next_mode) {
            mode = next_mode;
            mode_started_at = now;
        }
        uint32_t color = status_led_color(mode, now - mode_started_at);
        if (status.source == AUDIO_SOURCE_SPEAKER && now - speaker_flash_at < 900) {
            color = (now - speaker_flash_at) % 300 < 150 ? purple(LED_BRIGHT) : 0;
        }
        if (now < show_white_until && mode != LED_OFFLINE_PLAYING) color = 0x010101 * LED_BRIGHT;
        if (strip && color != previous_color) {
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
