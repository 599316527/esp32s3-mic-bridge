#include "offline_opus.h"

#include <stdatomic.h>
#include <string.h>
#include "opus.h"
#include "stream_core.h"

#ifdef MICBRIDGE_RP2040
#include "pico/multicore.h"
#include "pico/platform.h"
static uint32_t worker_stack[4096] __attribute__((aligned(8)));
static atomic_bool worker_started;
#else
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
static TaskHandle_t worker;
#endif

typedef struct {
    int16_t samples[2][OFFLINE_OPUS_FRAME * 2];
} pcm_slots_t;

static OpusDecoder *decoder;
static pcm_slots_t *pcm;
static atomic_bool pending;
static struct {
    const uint8_t *packet;
    uint32_t format;
    unsigned slot;
    bool reset;
} job;

static void decode(void)
{
    const uint32_t rate = AUDIO_FORMAT_RATE(job.format);
    const unsigned channels = AUDIO_FORMAT_CHANNELS(job.format);
    const uint32_t decode_rate = rate == 32000 ? 48000 : rate;
    const int frames = (int)(decode_rate / 50u);
    int16_t *samples = pcm->samples[job.slot];
    if (job.reset) opus_decoder_init(decoder, (opus_int32)decode_rate, (int)channels);
    const int packet_bytes = (int)OFFLINE_OPUS_PACKET(channels);
    if (opus_decode(decoder, job.packet, packet_bytes, samples, frames, 0) != frames) {
        memset(samples, 0, (size_t)frames * channels * sizeof(*samples));
    }
    if (rate == 32000) {
        for (size_t i = 0, j = 0; i < (size_t)frames * channels; i += 3 * channels, j += 2 * channels) {
            for (unsigned c = 0; c < channels; ++c) {
                samples[j + c] = samples[i + c];
                samples[j + channels + c] = (int16_t)(((int)samples[i + channels + c] +
                                                     samples[i + 2 * channels + c]) / 2);
            }
        }
    }
    atomic_store_explicit(&pending, false, memory_order_release);
}

#ifdef MICBRIDGE_RP2040
static void decoder_task(void)
{
    multicore_lockout_victim_init();
    atomic_store_explicit(&worker_started, true, memory_order_release);
    while (true) {
        if (atomic_load_explicit(&pending, memory_order_acquire)) decode();
        else __wfe();
    }
}
#else
static void decoder_task(void *arg)
{
    (void)arg;
    while (true) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        if (atomic_load_explicit(&pending, memory_order_acquire)) decode();
    }
}
#endif

bool offline_opus_init(void *workspace, size_t size)
{
    const size_t required = sizeof(*pcm) + (size_t)opus_decoder_get_size(2);
#ifndef MICBRIDGE_RP2040
    workspace = heap_caps_malloc(required, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    size = required;
    if (!workspace) return false;
#endif
    if (size < required) return false;
    pcm = workspace;
    decoder = (OpusDecoder *)((uint8_t *)workspace + sizeof(*pcm));
#ifdef MICBRIDGE_RP2040
    multicore_launch_core1_with_stack(decoder_task, worker_stack, sizeof(worker_stack));
    while (!atomic_load_explicit(&worker_started, memory_order_acquire)) tight_loop_contents();
#else
    if (xTaskCreatePinnedToCore(decoder_task, "offline_opus", 16384, NULL, 9, &worker, 1) != pdPASS) {
        heap_caps_free(workspace);
        decoder = NULL;
        return false;
    }
#endif
    return true;
}

bool offline_opus_supported(void) { return decoder != NULL; }

size_t offline_opus_stream_reserve(void)
{
#ifdef MICBRIDGE_RP2040
    return (sizeof(*pcm) + (size_t)opus_decoder_get_size(2) + 3u) & ~(size_t)3u;
#else
    return 0;
#endif
}

bool offline_opus_ready(void) { return !atomic_load_explicit(&pending, memory_order_acquire); }

void offline_opus_decode(const uint8_t *packet, uint32_t format, unsigned slot, bool reset)
{
    job.packet = packet;
    job.format = format;
    job.slot = slot;
    job.reset = reset;
    atomic_store_explicit(&pending, true, memory_order_release);
#ifdef MICBRIDGE_RP2040
    __sev();
#else
    xTaskNotifyGive(worker);
#endif
}

const uint8_t *offline_opus_samples(unsigned slot)
{
    return (const uint8_t *)pcm->samples[slot];
}

void offline_opus_wait(void)
{
    while (!offline_opus_ready()) {
#ifdef MICBRIDGE_RP2040
        tight_loop_contents();
#else
        vTaskDelay(1);
#endif
    }
}
