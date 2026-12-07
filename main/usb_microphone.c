#include "usb_microphone.h"

#include <stdatomic.h>

#include "audio_stream.h"
#include "device/usbd_pvt.h"
#include "esp_private/usb_phy.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "tusb.h"

static _Atomic uint32_t microphone_rate = AUDIO_SAMPLE_RATE;
static esp_timer_handle_t profile_timer;
static esp_timer_handle_t reconnect_timer;

uint32_t usb_microphone_rate(void)
{
    return atomic_load(&microphone_rate);
}

static uint32_t selected_rate(void)
{
    return audio_stream_selected_source() == AUDIO_SOURCE_USB ? AUDIO_USB_SAMPLE_RATE : AUDIO_SAMPLE_RATE;
}

static void reconnect_profile(void *arg)
{
    (void)arg;
    atomic_store(&microphone_rate, selected_rate());
    tud_connect();
}

static void queue_profile_reconnect(void *arg)
{
    usbd_defer_func(reconnect_profile, arg, false);
}

static void apply_profile(void *arg)
{
    (void)arg;
    const uint32_t current_rate = usb_microphone_rate();
    if (current_rate == 0 || current_rate == selected_rate()) return;
    tud_disconnect();
    atomic_store(&microphone_rate, 0);
    audio_stream_usb(false);
    ESP_ERROR_CHECK(esp_timer_start_once(reconnect_timer, 300000));
}

static void queue_profile_change(void *arg)
{
    usbd_defer_func(apply_profile, arg, false);
}

void usb_microphone_schedule_profile(void)
{
    // Let the host receive the WebUSB control response before disconnecting.
    const esp_err_t result = esp_timer_start_once(profile_timer, 100000);
    if (result != ESP_ERR_INVALID_STATE) ESP_ERROR_CHECK(result);
}

static void usb_task(void *arg)
{
    (void)arg;
    while (1) tud_task();
}

static void playback_clock_task(void *arg)
{
    (void)arg;
    TickType_t last_wake = xTaskGetTickCount();
    while (1) {
        audio_stream_clock();
        vTaskDelayUntil(&last_wake, pdMS_TO_TICKS(1));
    }
}

esp_err_t usb_microphone_init(void)
{
    const usb_phy_config_t phy_config = {
        .controller = USB_PHY_CTRL_OTG,
        .target = USB_PHY_TARGET_INT,
        .otg_mode = USB_OTG_MODE_DEVICE,
    };
    usb_phy_handle_t phy;
    esp_err_t error = usb_new_phy(&phy_config, &phy);
    if (error != ESP_OK) {
        return error;
    }
    if (!tusb_init()) {
        return ESP_FAIL;
    }
    const esp_timer_create_args_t profile_timer_config = {
        .callback = queue_profile_change, .name = "usb_profile",
    };
    error = esp_timer_create(&profile_timer_config, &profile_timer);
    if (error != ESP_OK) return error;
    const esp_timer_create_args_t reconnect_timer_config = {
        .callback = queue_profile_reconnect, .name = "usb_reconnect",
    };
    error = esp_timer_create(&reconnect_timer_config, &reconnect_timer);
    if (error != ESP_OK) return error;
    if (xTaskCreatePinnedToCore(usb_task, "usb_audio", 4096, NULL, 20,
                                NULL, 1) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    return xTaskCreatePinnedToCore(playback_clock_task, "audio_clock", 3072,
                                   NULL, 10, NULL, 0) == pdPASS ?
           ESP_OK : ESP_ERR_NO_MEM;
}

bool tud_audio_tx_done_pre_load_cb(uint8_t rhport, uint8_t func_id,
                                  uint8_t ep_in, uint8_t alt)
{
    (void)rhport;
    (void)func_id;
    (void)ep_in;
    (void)alt;
    uint8_t packet[AUDIO_MAX_PACKET_BYTES];
    const size_t size = usb_microphone_rate() * 2u / 1000u;
    audio_stream_usb_read(packet, size);
    return tud_audio_write(packet, size) == size;
}

bool tud_audio_set_itf_cb(uint8_t rhport, const tusb_control_request_t *request)
{
    (void)rhport;
    if (request->wIndex == 1) {
        audio_stream_usb(request->wValue == 1);
    }
    return true;
}

bool tud_audio_set_itf_close_EP_cb(uint8_t rhport, const tusb_control_request_t *request)
{
    (void)rhport;
    (void)request;
    audio_stream_usb(false);
    return true;
}

void tud_umount_cb(void)
{
    audio_stream_usb(false);
    audio_stream_release(AUDIO_SOURCE_USB);
}

void tud_suspend_cb(bool remote_wakeup)
{
    (void)remote_wakeup;
    audio_stream_usb(false);
}
