#include "usb_microphone.h"

#include "audio_stream.h"
#include "esp_private/usb_phy.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "tusb.h"

static void usb_task(void *arg)
{
    (void)arg;
    while (1) {
        tud_task();
    }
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
    uint8_t packet[AUDIO_PACKET_BYTES];
    audio_stream_usb_read(packet, sizeof(packet));
    return tud_audio_write(packet, sizeof(packet)) == sizeof(packet);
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
}

void tud_suspend_cb(bool remote_wakeup)
{
    (void)remote_wakeup;
    audio_stream_usb(false);
}
