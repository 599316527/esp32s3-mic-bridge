#include "sticks3_speaker.h"
#include "sticks3_board.h"
#include "stream_core.h"

#include <stdatomic.h>
#include <string.h>
#include "driver/i2s_std.h"
#include "esp_check.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"

enum { OUTPUT_RATE = 48000, OUTPUT_FRAMES = OUTPUT_RATE / 1000, ENABLED = 0x80 };
typedef struct {
    uint32_t format;
    uint8_t pcm[AUDIO_MAX_PACKET_BYTES];
} speaker_packet_t;

static const char *TAG = "sticks3-speaker";
static atomic_uint settings;
static QueueHandle_t packets;
static TaskHandle_t task;
static i2s_chan_handle_t tx;

bool sticks3_speaker_enabled(void) { return atomic_load(&settings) & ENABLED; }

void sticks3_speaker_set(bool enable, unsigned volume)
{
    if (!task) return;
    atomic_store(&settings, (enable ? ENABLED : 0) | volume);
    xTaskNotifyGive(task);
}

void sticks3_speaker_feed(const uint8_t *packet, size_t bytes, uint32_t format)
{
    if (!sticks3_speaker_enabled()) return;
    speaker_packet_t item = {.format = format};
    memcpy(item.pcm, packet, bytes);
    xQueueSend(packets, &item, 0);
}

static int32_t sample16(const uint8_t *sample)
{
    return (int16_t)(sample[0] | ((uint16_t)sample[1] << 8));
}

static int32_t mono_sample(const uint8_t *pcm, unsigned frame, unsigned channels)
{
    const uint8_t *sample = pcm + frame * channels * 2;
    const int32_t left = sample16(sample);
    return channels == 2 ? (left + sample16(sample + 2)) / 2 : left;
}

static void speaker_task(void *arg)
{
    (void)arg;
    static const int gains[] = {5, 12, 26};
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        if (!sticks3_speaker_enabled()) continue;
        xQueueReset(packets);
        const esp_err_t clock = i2s_channel_enable(tx);
        if (clock != ESP_OK) {
            ESP_LOGE(TAG, "I2S enable: %s", esp_err_to_name(clock));
            atomic_fetch_and(&settings, ~ENABLED);
            continue;
        }
        const esp_err_t power = sticks3_speaker_power(true);
        if (power != ESP_OK) atomic_fetch_and(&settings, ~ENABLED);
        int32_t previous_sample = 0;
        uint32_t previous_format = 0;
        while (sticks3_speaker_enabled()) {
            int16_t samples[OUTPUT_FRAMES * 2] = {0};
            speaker_packet_t packet;
            if (xQueueReceive(packets, &packet, pdMS_TO_TICKS(3))) {
                const unsigned channels = AUDIO_FORMAT_CHANNELS(packet.format);
                const unsigned frames = AUDIO_FORMAT_RATE(packet.format) / 1000;
                const int gain = gains[atomic_load(&settings) & 3];
                if (packet.format != previous_format) previous_sample = mono_sample(packet.pcm, 0, channels);
                for (unsigned i = 0; i < OUTPUT_FRAMES; i++) {
                    const unsigned frame = i * frames / OUTPUT_FRAMES;
                    int32_t mono = mono_sample(packet.pcm, frame, channels);
                    if (frames != OUTPUT_FRAMES) {
                        const int fraction = i * frames % OUTPUT_FRAMES;
                        const int32_t left = frame ? mono_sample(packet.pcm, frame - 1, channels) : previous_sample;
                        mono = left + (mono - left) * fraction / OUTPUT_FRAMES;
                    }
                    samples[2 * i] = samples[2 * i + 1] = mono * gain / 100;
                }
                previous_sample = mono_sample(packet.pcm, frames - 1, channels);
                previous_format = packet.format;
            } else {
                previous_sample = 0;
                previous_format = 0;
            }
            size_t written;
            const esp_err_t result = i2s_channel_write(tx, samples, sizeof(samples), &written, 10);
            if (result != ESP_OK) {
                ESP_LOGE(TAG, "I2S write: %s", esp_err_to_name(result));
                atomic_fetch_and(&settings, ~ENABLED);
            }
        }
        ESP_ERROR_CHECK_WITHOUT_ABORT(sticks3_speaker_power(false));
        ESP_ERROR_CHECK_WITHOUT_ABORT(i2s_channel_disable(tx));
    }
}

esp_err_t sticks3_speaker_start(void)
{
    i2s_chan_config_t channel = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
    channel.dma_desc_num = 4;
    channel.dma_frame_num = OUTPUT_FRAMES;
    channel.auto_clear_after_cb = true;
    const i2s_std_config_t mode = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(OUTPUT_RATE),
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
        .gpio_cfg = {
            .mclk = GPIO_NUM_18, .bclk = GPIO_NUM_17, .ws = GPIO_NUM_15,
            .dout = GPIO_NUM_14, .din = I2S_GPIO_UNUSED,
        },
    };
    ESP_RETURN_ON_ERROR(i2s_new_channel(&channel, &tx, NULL), TAG, "I2S channel");
    ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(tx, &mode), TAG, "I2S mode");
    ESP_RETURN_ON_ERROR(sticks3_speaker_power(false), TAG, "speaker amp off");
    packets = xQueueCreate(8, sizeof(speaker_packet_t));
    ESP_RETURN_ON_FALSE(packets, ESP_ERR_NO_MEM, TAG, "speaker queue");
    return xTaskCreatePinnedToCore(speaker_task, "sticks3_speaker", 3072, NULL, 6, &task, 1) == pdPASS ?
        ESP_OK : ESP_ERR_NO_MEM;
}
