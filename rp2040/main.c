#include <stdio.h>
#include <string.h>

#include "audio_protocol.h"
#include "device_identity.h"
#include "hardware/structs/usb.h"
#include "hardware/sync.h"
#include "hardware/watchdog.h"
#include "pico/stdlib.h"
#include "pico/unique_id.h"
#include "tusb.h"
#include "usb_microphone.h"

#define BUFFER_SECONDS 6u
#define MIC_QUEUE_PACKETS 8u

static uint8_t audio_buffer[BUFFER_SECONDS * AUDIO_BYTES_PER_SECOND];
static stream_core_t stream;
static device_identity_t identity;
static uint8_t mic_packets[MIC_QUEUE_PACKETS][AUDIO_PACKET_BYTES];
static size_t mic_head;
static size_t mic_count;
static bool mic_selected;
static uint64_t last_frame;
static bool restart_requested;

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
    return AUDIO_SAMPLE_RATE;
}

stream_core_t audio_stream_status(void)
{
    return stream;
}

stream_result_t audio_stream_command(audio_source_t source, uint8_t opcode, uint32_t argument)
{
    (void)source;
    if (opcode == 6) {
        if (argument < AUDIO_MIN_PREFILL_SECONDS || argument > AUDIO_MAX_PREFILL_SECONDS) {
            return STREAM_INVALID;
        }
        const uint32_t seconds = argument < BUFFER_SECONDS ? argument : BUFFER_SECONDS;
        return stream_core_set_prefill_seconds(&stream, seconds);
    }
    if (opcode == 1) return stream_core_begin(&stream, argument, AUDIO_SAMPLE_RATE);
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
    if (session != stream.session) return STREAM_CONFLICT;
    const stream_result_t result = stream_core_append(&stream, data, size, offset);
    if (result == STREAM_INVALID || result == STREAM_FULL) {
        stream.state = STREAM_FAILED;
        stream.error = "Audio packet rejected";
    }
    return result;
}

static void render_packet(void)
{
    if (!stream.usb_active) {
        uint8_t discard[AUDIO_PACKET_BYTES];
        stream_core_render(&stream, discard, sizeof(discard));
        return;
    }
    if (mic_count == MIC_QUEUE_PACKETS) {
        mic_head = (mic_head + 1) % MIC_QUEUE_PACKETS;
        mic_count--;
    }
    const size_t tail = (mic_head + mic_count) % MIC_QUEUE_PACKETS;
    stream_core_render(&stream, mic_packets[tail], AUDIO_PACKET_BYTES);
    mic_count++;
}

static void set_capture(bool active)
{
    stream_core_usb(&stream, active);
    mic_head = mic_count = 0;
    if (active) {
        memset(mic_packets, 0, 2 * AUDIO_PACKET_BYTES);
        mic_count = 2;
    }
}

bool tud_audio_tx_done_pre_load_cb(uint8_t rhport, uint8_t func_id, uint8_t ep_in, uint8_t alt)
{
    (void)rhport;
    (void)func_id;
    (void)ep_in;
    (void)alt;
    static const uint8_t silence[AUDIO_PACKET_BYTES];
    const bool queued = mic_count != 0;
    const uint8_t *packet = queued ? mic_packets[mic_head] : silence;
    const bool written = tud_audio_write(packet, AUDIO_PACKET_BYTES) == AUDIO_PACKET_BYTES;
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

int main(void)
{
    pico_unique_board_id_t id;
    pico_get_unique_board_id(&id);
    const uint8_t *serial_id = id.id + PICO_UNIQUE_BOARD_ID_SIZE_BYTES - 6;
    snprintf(identity.serial, sizeof(identity.serial), "%02X%02X%02X%02X%02X%02X",
             serial_id[0], serial_id[1], serial_id[2], serial_id[3], serial_id[4], serial_id[5]);
    device_identity_format_names(&identity);
    stream_core_init(&stream, audio_buffer, sizeof(audio_buffer));
    if (!tusb_init()) panic("USB initialization failed");

    last_frame = time_us_64();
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
        if (tud_mounted() && !tud_suspended()) continue;
        while (now - last_frame >= 1000) {
            render_packet();
            last_frame += 1000;
        }
    }
}
