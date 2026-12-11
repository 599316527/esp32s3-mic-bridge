#include <stdio.h>
#include <string.h>

#include "audio_protocol.h"
#include "device_identity.h"
#include "hardware/gpio.h"
#include "hardware/structs/ioqspi.h"
#include "hardware/structs/sio.h"
#include "hardware/structs/usb.h"
#include "hardware/sync.h"
#include "hardware/watchdog.h"
#include "name_storage.h"
#include "offline_opus.h"
#include "stream_opus.h"
#include "pico/multicore.h"
#include "pico/stdlib.h"
#include "pico/unique_id.h"
#include "tusb.h"
#include "usb_microphone.h"

#define MIC_QUEUE_PACKETS 8u

static _Alignas(8) uint8_t audio_buffer[208 * 1024];
static stream_core_t stream;
static device_identity_t identity;
static uint8_t mic_packets[MIC_QUEUE_PACKETS][AUDIO_MAX_PACKET_BYTES];
static size_t mic_head;
static size_t mic_count;
static bool mic_selected;
static uint64_t last_frame;
static bool restart_requested;
static uint32_t configured_format;
static uint32_t microphone_format;
static uint64_t profile_change_at;
static uint64_t last_usb_activity;
static bool usb_online;
static bool offline_selected;

static void set_capture(bool active);

void audio_protocol_request_restart(void)
{
    restart_requested = true;
}

const device_identity_t *device_identity(void)
{
    return &identity;
}

uint32_t usb_microphone_rate(void)
{
    return AUDIO_FORMAT_RATE(microphone_format);
}

uint8_t usb_microphone_channels(void)
{
    return AUDIO_FORMAT_CHANNELS(microphone_format);
}

audio_source_t usb_microphone_source(void)
{
    return offline_selected ? AUDIO_SOURCE_OFFLINE : AUDIO_SOURCE_USB;
}

uint32_t audio_stream_format(audio_source_t source)
{
    (void)source;
    return configured_format;
}

bool usb_microphone_source_ready(audio_source_t source)
{
    return source == AUDIO_SOURCE_USB && !offline_selected && profile_change_at == 0;
}

static void schedule_profile(void)
{
    if (!profile_change_at) profile_change_at = time_us_64() + 100000;
}

void audio_stream_lock(void) {}
void audio_stream_unlock(void) {}

bool audio_stream_prepare_store(void)
{
    if (offline_selected || stream_core_playback_requested(&stream)) return false;
    stream_core_stop(&stream);
    return true;
}

void audio_stream_set_connected(audio_source_t source, bool connected)
{
    const bool was_online = usb_online;
    usb_online = connected;
    if (connected) {
        last_usb_activity = time_us_64();
    } else {
        audio_protocol_store_disconnect(source);
        if (was_online && offline_audio_format()) {
            stream_core_stop(&stream);
            offline_selected = true;
            if (microphone_format != offline_audio_format()) schedule_profile();
        }
    }
}

stream_result_t audio_stream_select_source(audio_source_t source)
{
    if (source != AUDIO_SOURCE_USB) return STREAM_INVALID;
    if (offline_selected) {
        offline_audio_pause();
        offline_selected = false;
        if (microphone_format != configured_format) schedule_profile();
    }
    return STREAM_OK;
}

void audio_stream_toggle_offline(void)
{
    const uint32_t format = offline_audio_format();
    if (!format || usb_online || audio_protocol_store_busy()) return;
    if (!offline_selected) {
        stream_core_stop(&stream);
        offline_selected = true;
        if (microphone_format != format) schedule_profile();
    }
    offline_audio_toggle();
}

stream_core_t audio_stream_status(void)
{
    return stream;
}

stream_result_t audio_stream_command(audio_source_t source, uint8_t opcode, uint32_t argument)
{
    if (offline_selected || audio_protocol_store_busy()) return STREAM_CONFLICT;
    if (opcode == 6) {
        return stream_core_set_prefill_seconds(&stream, argument);
    }
    if (opcode == AUDIO_COMMAND_FORMAT || opcode == AUDIO_COMMAND_SAMPLE_RATE) {
        if (stream_core_playback_requested(&stream)) return STREAM_CONFLICT;
        if (opcode == AUDIO_COMMAND_SAMPLE_RATE) {
            if (!stream_core_valid_sample_rate(argument)) return STREAM_INVALID;
            argument = AUDIO_FORMAT(argument, AUDIO_FORMAT_CHANNELS(configured_format));
        }
        if (!stream_core_valid_format(argument)) return STREAM_INVALID;
        if (argument != configured_format) {
            if (!pico_format_store(argument)) return STREAM_INVALID;
            stream_core_stop(&stream);
            stream_core_set_format(&stream, argument);
            configured_format = argument;
            schedule_profile();
        }
        return STREAM_OK;
    }
    if (opcode == 1 || opcode == AUDIO_COMMAND_BEGIN_STEREO || opcode == AUDIO_COMMAND_BEGIN_OPUS) {
        const bool compressed = opcode == AUDIO_COMMAND_BEGIN_OPUS;
        const uint32_t channels = opcode == 1 ? 1 : 2;
        if (!usb_microphone_source_ready(source) ||
            (!compressed && AUDIO_FORMAT_CHANNELS(configured_format) != channels)) return STREAM_CONFLICT;
        return stream_audio_begin(&stream, argument, configured_format, compressed);
    }
    if (argument != stream.session) return STREAM_CONFLICT;
    switch (opcode) {
    case 2: return stream_core_arm(&stream);
    case 3: stream_core_stop(&stream); return STREAM_OK;
    case 4: return stream_core_pause(&stream);
    case 5: return stream_core_resume(&stream);
    default: return STREAM_INVALID;
    }
}

stream_result_t audio_stream_append(audio_source_t source, uint32_t session, uint32_t offset,
                                   const uint8_t *data, size_t size)
{
    (void)source;
    if (offline_selected || audio_protocol_store_busy() || session != stream.session) return STREAM_CONFLICT;
    const stream_result_t result = stream_core_append(&stream, data, size, offset);
    if (result == STREAM_INVALID || result == STREAM_FULL) {
        stream.state = STREAM_FAILED;
        stream.error = "Audio packet rejected";
    }
    return result;
}

static void render_packet(void)
{
    if (!microphone_format) return;
    const size_t size = usb_microphone_rate() * usb_microphone_channels() * 2u / 1000u;
    uint8_t discard[AUDIO_MAX_PACKET_BYTES];
    if (mic_count == MIC_QUEUE_PACKETS) {
        mic_head = (mic_head + 1) % MIC_QUEUE_PACKETS;
        mic_count--;
    }
    const size_t tail = (mic_head + mic_count) % MIC_QUEUE_PACKETS;
    uint8_t *packet = stream.usb_active ? mic_packets[tail] : discard;
    if (offline_selected) {
        offline_audio_render(microphone_format, packet, size);
        if (offline_audio_format() != microphone_format) schedule_profile();
    } else {
        stream_audio_render(&stream, packet, size);
    }
    if (stream.usb_active) mic_count++;
}

static void set_capture(bool active)
{
    stream_core_usb(&stream, active);
    mic_head = mic_count = 0;
    if (active) {
        memset(mic_packets, 0, 2 * sizeof(mic_packets[0]));
        mic_count = 2;
    }
}

bool tud_audio_tx_done_pre_load_cb(uint8_t rhport, uint8_t func_id, uint8_t ep_in, uint8_t alt)
{
    (void)rhport;
    (void)func_id;
    (void)ep_in;
    (void)alt;
    static const uint8_t silence[AUDIO_MAX_PACKET_BYTES];
    const bool queued = mic_count != 0;
    const uint8_t *packet = queued ? mic_packets[mic_head] : silence;
    const size_t size = usb_microphone_rate() * usb_microphone_channels() * 2u / 1000u;
    const bool written = tud_audio_write(packet, size) == size;
    if (written && queued) {
        mic_head = (mic_head + 1) % MIC_QUEUE_PACKETS;
        mic_count--;
    }
    return written;
}

bool tud_audio_set_itf_cb(uint8_t rhport, const tusb_control_request_t *request)
{
    (void)rhport;
    if (request->wIndex == 1) {
        mic_selected = request->wValue == 1;
        set_capture(mic_selected);
    }
    return true;
}

bool tud_audio_set_itf_close_EP_cb(uint8_t rhport, const tusb_control_request_t *request)
{
    (void)rhport;
    if (request->wIndex != 1) return true;

    // The RP2040 TinyUSB ISO driver leaves EP1 IN armed when the host closes the stream.
    const uint32_t irq = save_and_disable_interrupts();
    const bool can_abort = rp2040_chip_version() >= 2;
    if (can_abort) {
        hw_set_bits(&usb_hw->abort, USB_EP_ABORT_EP1_IN_BITS);
        const absolute_time_t deadline = make_timeout_time_us(1000);
        while (!(usb_hw->abort_done & USB_EP_ABORT_DONE_EP1_IN_BITS) && !time_reached(deadline)) {
            tight_loop_contents();
        }
    }
    usb_dpram->ep_ctrl[0].in = 0;
    usb_dpram->ep_buf_ctrl[1].in = 0;
    hw_clear_bits(&usb_hw->buf_status, USB_BUFF_STATUS_EP1_IN_BITS);
    if (can_abort) {
        hw_clear_bits(&usb_hw->abort_done, USB_EP_ABORT_DONE_EP1_IN_BITS);
        hw_clear_bits(&usb_hw->abort, USB_EP_ABORT_EP1_IN_BITS);
    }
    restore_interrupts(irq);
    mic_selected = false;
    set_capture(false);
    return true;
}

void tud_suspend_cb(bool remote_wakeup)
{
    (void)remote_wakeup;
    set_capture(false);
    if (!profile_change_at) audio_stream_set_connected(AUDIO_SOURCE_USB, false);
}

void tud_resume_cb(void)
{
    set_capture(mic_selected);
}

void tud_umount_cb(void)
{
    mic_selected = false;
    set_capture(false);
    stream_core_stop(&stream);
    if (!profile_change_at) audio_stream_set_connected(AUDIO_SOURCE_USB, false);
}

void tud_mount_cb(void)
{
    tud_sof_cb_enable(true);
}

void tud_sof_cb(uint32_t frame_count)
{
    (void)frame_count;
    last_frame = time_us_64();
    render_packet();
}

static bool __no_inline_not_in_flash_func(bootsel_pressed)(void)
{
    const uint32_t irq = save_and_disable_interrupts();
    io_rw_32 *select = &ioqspi_hw->io[1].ctrl;
    const uint32_t saved = *select;
    *select = (saved & ~IO_QSPI_GPIO_QSPI_SS_CTRL_OEOVER_BITS) |
        (GPIO_OVERRIDE_LOW << IO_QSPI_GPIO_QSPI_SS_CTRL_OEOVER_LSB);
    for (unsigned i = 0; i < 1000; i++) __asm volatile("nop");
    const bool pressed = (sio_hw->gpio_hi_in & (1u << 1)) == 0;
    *select = saved;
    restore_interrupts(irq);
    return pressed;
}

int main(void)
{
    pico_unique_board_id_t id;
    pico_get_unique_board_id(&id);
    const uint8_t *serial_id = id.id + PICO_UNIQUE_BOARD_ID_SIZE_BYTES - 6;
    snprintf(identity.serial, sizeof(identity.serial), "%02X%02X%02X%02X%02X%02X",
             serial_id[0], serial_id[1], serial_id[2], serial_id[3], serial_id[4], serial_id[5]);
    device_identity_format_names(&identity);
    stream_core_init(&stream, audio_buffer, sizeof(audio_buffer));
    if (!offline_opus_init(audio_buffer, sizeof(audio_buffer))) panic("Opus initialization failed");
    offline_audio_init(offline_board_flash());
    offline_selected = offline_audio_format() != 0;
    configured_format = pico_format_load();
    microphone_format = offline_selected ? offline_audio_format() : configured_format;
    stream_core_set_format(&stream, configured_format);
#ifdef PICO_DEFAULT_LED_PIN
    gpio_init(PICO_DEFAULT_LED_PIN);
    gpio_put(PICO_DEFAULT_LED_PIN, false);
    gpio_set_dir(PICO_DEFAULT_LED_PIN, GPIO_OUT);
#endif
    if (!tusb_init()) panic("USB initialization failed");

    last_frame = time_us_64();
    uint64_t next_button_sample = last_frame;
    bool button_sample = false;
    bool button_down = false;
#ifdef PICO_DEFAULT_LED_PIN
    uint64_t led_started_at = 0;
#endif
    for (;;) {
        tud_task_ext(0, false);
        if (restart_requested) {
            tud_disconnect();
            sleep_ms(100);
            watchdog_reboot(0, 0, 0);
            for (;;) tight_loop_contents();
        }
        // Use the host's USB frame clock even when the microphone is closed.
        // Keep playback advancing if the host suspends the bus.
        const uint64_t now = time_us_64();
        if (usb_online && now - last_usb_activity > 90000000) audio_stream_set_connected(AUDIO_SOURCE_USB, false);
        if (now >= next_button_sample) {
            multicore_lockout_start_blocking();
            const bool pressed = bootsel_pressed();
            multicore_lockout_end_blocking();
            if (pressed == button_sample && pressed != button_down) {
                button_down = pressed;
                if (!pressed) {
                    if (usb_online) audio_protocol_request_stream(AUDIO_SOURCE_USB);
                    else audio_stream_toggle_offline();
                }
            }
            button_sample = pressed;
            next_button_sample = now + 20000;
#ifdef PICO_DEFAULT_LED_PIN
            const bool playing = offline_selected && offline_audio_is_playing();
            if (!playing) led_started_at = 0;
            else if (!led_started_at) led_started_at = now;
            gpio_put(PICO_DEFAULT_LED_PIN, playing && (now - led_started_at) % 2000000 < 1000000);
#endif
        }
        if (profile_change_at && now >= profile_change_at) {
            if (microphone_format != 0) {
                tud_disconnect();
                usb_online = false;
                mic_selected = false;
                set_capture(false);
                microphone_format = 0;
                profile_change_at = now + 300000;
            } else {
                microphone_format = offline_selected ? offline_audio_format() : configured_format;
                profile_change_at = 0;
                tud_connect();
            }
        }
        if (microphone_format == 0) {
            last_frame = now;
            continue;
        }
        if (tud_mounted() && !tud_suspended()) continue;
        while (now - last_frame >= 1000) {
            render_packet();
            last_frame += 1000;
        }
    }
}
