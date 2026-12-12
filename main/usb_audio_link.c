#include <string.h>
#include "audio_protocol.h"
#include "device_identity.h"
#include "usb_microphone.h"
#ifdef ESP_PLATFORM
#include "esp_app_desc.h"
#endif
#include "tusb.h"
#include "usb_audio_link.h"

#define USB_AUDIO_STATUS_REQUEST 0x40
#define USB_AUDIO_COMMAND_REQUEST 0x41
#define USB_MS_OS_REQUEST 0x42
#define USB_AUDIO_SELECT_REQUEST 0x43
#define USB_AUDIO_VERSION_REQUEST 0x44
#define USB_DEVICE_NAME_REQUEST 0x45
#define USB_DEVICE_RESTART_REQUEST 0x46
#define USB_STREAM_REQUEST 0x47
#define USB_AUDIO_PROFILE_REQUEST 0x48
#define USB_AUDIO_CHANNELS_REQUEST 0x49
#define USB_AUDIO_STORE_REQUEST 0x4a
#define USB_AUDIO_SEGMENTS_REQUEST 0x4b
#define USB_NEXT_TRACK_REQUEST 0x4c
#define USB_AUDIO_HEADER_SIZE 12

static stream_result_t last_result;

// The OS descriptor binds WinUSB to the data interface only.
static const struct __attribute__((packed)) {
    uint8_t headers[26];
    uint8_t compatible_id[20];
    uint16_t property_header[4];
    uint16_t property_name[21];
    uint16_t property_data_size;
    uint16_t property_data[40];
} ms_os_descriptors = {
    .headers = {
        10, 0, 0, 0, 0, 0, 3, 6, 178, 0,
        8, 0, 1, 0, 0, 0, 168, 0,
        8, 0, 2, 0, USB_AUDIO_LINK_INTERFACE, 0, 160, 0,
    },
    .compatible_id = {20, 0, 3, 0, 'W', 'I', 'N', 'U', 'S', 'B'},
    .property_header = {132, 4, 7, 42},
    .property_name = u"DeviceInterfaceGUIDs",
    .property_data_size = 80,
    .property_data = u"{18A31AD8-7746-4D6F-9733-80A505BC1D81}\0",
};
_Static_assert(sizeof(ms_os_descriptors) == 178, "Microsoft OS descriptor length mismatch");

const uint8_t *tud_descriptor_bos_cb(void)
{
    static const uint8_t bos[] = {
        TUD_BOS_DESCRIPTOR(TUD_BOS_DESC_LEN + TUD_BOS_MICROSOFT_OS_DESC_LEN, 1),
        TUD_BOS_MS_OS_20_DESCRIPTOR(sizeof(ms_os_descriptors), USB_MS_OS_REQUEST),
    };
    return bos;
}

bool tud_vendor_control_xfer_cb(uint8_t rhport, uint8_t stage, const tusb_control_request_t *request)
{
    static uint8_t status[AUDIO_STATUS_SIZE];
    static uint8_t command[5];
    static uint8_t name[DEVICE_NAME_INFO_MAX];
    switch (request->bRequest) {
    case USB_MS_OS_REQUEST:
        if (request->bmRequestType != 0xc0 || request->wIndex != 7) return false;
        return stage != CONTROL_STAGE_SETUP ||
            tud_control_xfer(rhport, request, (void *)&ms_os_descriptors, sizeof(ms_os_descriptors));
    case USB_AUDIO_STATUS_REQUEST:
        if (request->bmRequestType != 0xc1 || request->wIndex != USB_AUDIO_LINK_INTERFACE) return false;
        if (stage != CONTROL_STAGE_SETUP) return true;
        if (usb_microphone_source_ready(AUDIO_SOURCE_USB)) {
            audio_stream_set_connected(AUDIO_SOURCE_USB, true);
        }
        audio_protocol_status(status, last_result, 0, usb_microphone_source_ready(AUDIO_SOURCE_USB),
                              AUDIO_SOURCE_USB);
        return tud_control_xfer(rhport, request, status, sizeof(status));
    case USB_AUDIO_PROFILE_REQUEST: {
        static uint8_t profile[AUDIO_PROFILE_SIZE];
        if (request->bmRequestType != 0xc1 || request->wIndex != USB_AUDIO_LINK_INTERFACE) return false;
        if (stage != CONTROL_STAGE_SETUP) return true;
        audio_protocol_profile(profile, AUDIO_SOURCE_USB);
        return tud_control_xfer(rhport, request, profile, sizeof(profile));
    }
    case USB_AUDIO_CHANNELS_REQUEST: {
        static uint8_t channels;
        if (request->bmRequestType != 0xc1 || request->wIndex != USB_AUDIO_LINK_INTERFACE) return false;
        if (stage != CONTROL_STAGE_SETUP) return true;
        channels = AUDIO_FORMAT_CHANNELS(audio_stream_format(AUDIO_SOURCE_USB));
        return tud_control_xfer(rhport, request, &channels, sizeof(channels));
    }
    case USB_AUDIO_SEGMENTS_REQUEST: {
        static uint8_t segments[OFFLINE_SEGMENTS_SIZE];
        if (request->bmRequestType != 0xc1 || request->wIndex != USB_AUDIO_LINK_INTERFACE) return false;
        if (stage != CONTROL_STAGE_SETUP) return true;
        return tud_control_xfer(rhport, request, segments, audio_protocol_store_segments(request->wValue, segments));
    }
    case USB_AUDIO_STORE_REQUEST: {
        static uint8_t space[OFFLINE_STATUS_SIZE];
        static uint8_t request_data[OFFLINE_BEGIN_BYTES + OFFLINE_NAME_BYTES];
        if (request->wIndex != USB_AUDIO_LINK_INTERFACE || request->wValue != 0) return false;
        if (request->bmRequestType == 0xc1) {
            if (stage != CONTROL_STAGE_SETUP) return true;
            if (usb_microphone_source_ready(AUDIO_SOURCE_USB)) {
                audio_stream_set_connected(AUDIO_SOURCE_USB, true);
            }
            audio_protocol_store_status(AUDIO_SOURCE_USB, space);
            return tud_control_xfer(rhport, request, space, sizeof(space));
        }
        if (request->bmRequestType != 0x41 || (request->wLength != 1 &&
            (request->wLength < OFFLINE_BEGIN_BYTES || request->wLength > sizeof(request_data)))) return false;
        if (stage == CONTROL_STAGE_SETUP) return tud_control_xfer(rhport, request, request_data, request->wLength);
        if (stage == CONTROL_STAGE_DATA) {
            audio_stream_set_connected(AUDIO_SOURCE_USB, true);
            audio_protocol_store_command(AUDIO_SOURCE_USB, request_data, request->wLength);
        }
        return true;
    }
    case USB_AUDIO_VERSION_REQUEST: {
        if (request->bmRequestType != 0xc1 || request->wIndex != USB_AUDIO_LINK_INTERFACE) return false;
        if (stage != CONTROL_STAGE_SETUP) return true;
#ifdef MICBRIDGE_RP2040
        const char *version = MICBRIDGE_FIRMWARE_VERSION;
#else
        const char *version = esp_app_get_description()->version;
#endif
        return tud_control_xfer(rhport, request, (void *)version, strlen(version));
    }
    case USB_AUDIO_COMMAND_REQUEST:
        if (request->bmRequestType != 0x41 || request->wIndex != USB_AUDIO_LINK_INTERFACE ||
            request->wLength != sizeof(command)) return false;
        if (stage == CONTROL_STAGE_SETUP) {
            command[0] = 0;
            return tud_control_xfer(rhport, request, command, sizeof(command));
        }
        if (stage == CONTROL_STAGE_DATA) {
            last_result = audio_stream_command(AUDIO_SOURCE_USB, command[0], audio_protocol_read32(command + 1));
        }
        return true;
    case USB_DEVICE_NAME_REQUEST:
        if (request->wIndex != USB_AUDIO_LINK_INTERFACE || request->wValue != 0) return false;
        if (request->bmRequestType == 0xc1) {
            if (stage != CONTROL_STAGE_SETUP) return true;
            const size_t length = device_name_info(name);
            return length && tud_control_xfer(rhport, request, name, length);
        }
        if (request->bmRequestType != 0x41 || !device_name_available() ||
            request->wLength == 0 || request->wLength > DEVICE_SUFFIX_MAX) return false;
        if (stage == CONTROL_STAGE_SETUP) {
            memset(name, 0, request->wLength);
            return tud_control_xfer(rhport, request, name, request->wLength);
        }
        return stage != CONTROL_STAGE_DATA || audio_protocol_rename(name, request->wLength);
    case USB_DEVICE_RESTART_REQUEST: {
        static uint8_t supported = 1;
        if (request->wIndex != USB_AUDIO_LINK_INTERFACE || request->wValue != 0) return false;
        if (request->bmRequestType == 0xc1) {
            return stage != CONTROL_STAGE_SETUP || tud_control_xfer(rhport, request, &supported, sizeof(supported));
        }
        if (request->bmRequestType != 0x41 || request->wLength != 0) return false;
        if (stage == CONTROL_STAGE_SETUP) return tud_control_status(rhport, request);
        if (stage == CONTROL_STAGE_ACK) audio_protocol_request_restart();
        return true;
    }
    case USB_STREAM_REQUEST: {
        static uint8_t requests;
        if (request->wIndex != USB_AUDIO_LINK_INTERFACE || request->wValue != 0) return false;
        if (request->bmRequestType == 0xc1) {
            if (stage != CONTROL_STAGE_SETUP) return true;
            if (usb_microphone_source_ready(AUDIO_SOURCE_USB)) {
                audio_stream_set_connected(AUDIO_SOURCE_USB, true);
            }
            requests = audio_protocol_stream_requests(AUDIO_SOURCE_USB);
            return tud_control_xfer(rhport, request, &requests, sizeof(requests));
        }
        if (request->bmRequestType != 0x41 || request->wLength != 0) return false;
        if (stage == CONTROL_STAGE_SETUP) return tud_control_status(rhport, request);
        if (stage == CONTROL_STAGE_ACK) audio_stream_set_connected(AUDIO_SOURCE_USB, false);
        return true;
    }
    case USB_AUDIO_SELECT_REQUEST:
        if (request->bmRequestType != 0x41 || request->wIndex != USB_AUDIO_LINK_INTERFACE ||
            request->wLength != 0) return false;
        if (stage != CONTROL_STAGE_SETUP) return true;
        if (audio_stream_select_source(AUDIO_SOURCE_USB) != STREAM_OK) return false;
        return tud_control_status(rhport, request);
#if CONFIG_MICBRIDGE_STICKS3
    case USB_NEXT_TRACK_REQUEST: {
        static uint8_t requests;
        if (request->bmRequestType != 0xc1 || request->wIndex != USB_AUDIO_LINK_INTERFACE || request->wValue != 0) return false;
        if (stage != CONTROL_STAGE_SETUP) return true;
        requests = audio_protocol_next_track_requests(AUDIO_SOURCE_USB);
        return tud_control_xfer(rhport, request, &requests, sizeof(requests));
    }
#endif
    default:
        return false;
    }
}

void tud_vendor_rx_cb(uint8_t itf, const uint8_t *frame, uint16_t size)
{
    (void)itf;
    if (size == 0) return;
    if (size != CFG_TUD_VENDOR_EPSIZE) {
        last_result = STREAM_INVALID;
        return;
    }
    const uint32_t payload = audio_protocol_read32(frame + 8);
    if (payload > size - USB_AUDIO_HEADER_SIZE) {
        last_result = STREAM_INVALID;
        return;
    }
    const uint32_t session = audio_protocol_read32(frame);
    const uint32_t offset = audio_protocol_read32(frame + 4);
    if (session == OFFLINE_USB_SESSION) {
        audio_stream_set_connected(AUDIO_SOURCE_USB, true);
        audio_protocol_store_data(AUDIO_SOURCE_USB, offset, frame + USB_AUDIO_HEADER_SIZE, payload);
    } else {
        last_result = audio_stream_append(AUDIO_SOURCE_USB, session, offset, frame + USB_AUDIO_HEADER_SIZE, payload);
    }
}
