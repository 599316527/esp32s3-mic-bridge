#include <string.h>

#include "device_identity.h"
#include "stream_core.h"
#include "tusb.h"
#include "usb_audio_link.h"
#include "usb_microphone.h"

#define CONFIG_TOTAL_BYTES (TUD_CONFIG_DESC_LEN + MIC_DESCRIPTOR_BYTES + 9 + 7)

static tusb_desc_device_t device = {
    .bLength = sizeof(tusb_desc_device_t),
    .bDescriptorType = TUSB_DESC_DEVICE,
    .bcdUSB = 0x0210,
    .bDeviceClass = TUSB_CLASS_MISC,
    .bDeviceSubClass = MISC_SUBCLASS_COMMON,
    .bDeviceProtocol = MISC_PROTOCOL_IAD,
    .bMaxPacketSize0 = 64,
#ifdef MICBRIDGE_RP2040
    .idVendor = 0xcafe,
    .idProduct = 0x4030,
#else
    .idVendor = 0x303a,
    .idProduct = 0x4001,
#endif
    .iManufacturer = 1,
    .iProduct = 2,
    .iSerialNumber = 3,
    .bNumConfigurations = 1,
};

static uint8_t configuration[] = {
    TUD_CONFIG_DESCRIPTOR(1, 3, 0, CONFIG_TOTAL_BYTES, 0, 250),
    TUD_AUDIO_DESC_IAD(0, 2, 0),
    TUD_AUDIO_DESC_STD_AC(0, 0, 0),
    TUD_AUDIO_DESC_CS_AC(0x0200, AUDIO_FUNC_MICROPHONE,
        TUD_AUDIO_DESC_CLK_SRC_LEN + TUD_AUDIO_DESC_INPUT_TERM_LEN +
        TUD_AUDIO_DESC_OUTPUT_TERM_LEN, 0),
    TUD_AUDIO_DESC_CLK_SRC(4, AUDIO_CLOCK_SOURCE_ATT_INT_FIX_CLK |
        AUDIO_CLOCK_SOURCE_ATT_CLK_SYC_SOF,
        (AUDIO_CTRL_R << AUDIO_CLOCK_SOURCE_CTRL_CLK_FRQ_POS) |
        (AUDIO_CTRL_R << AUDIO_CLOCK_SOURCE_CTRL_CLK_VAL_POS), 1, 0),
    TUD_AUDIO_DESC_INPUT_TERM(1, AUDIO_TERM_TYPE_IN_GENERIC_MIC, 0, 4, 1,
        AUDIO_CHANNEL_CONFIG_NON_PREDEFINED, 0, 0, 0),
    TUD_AUDIO_DESC_OUTPUT_TERM(3, AUDIO_TERM_TYPE_USB_STREAMING, 0, 1, 4, 0, 0),
    TUD_AUDIO_DESC_STD_AS_INT(1, 0, 0, 0),
    TUD_AUDIO_DESC_STD_AS_INT(1, 1, 1, 0),
    TUD_AUDIO_DESC_CS_AS_INT(3, 0, AUDIO_FORMAT_TYPE_I, AUDIO_DATA_FORMAT_TYPE_I_PCM,
        1, AUDIO_CHANNEL_CONFIG_NON_PREDEFINED, 0),
    TUD_AUDIO_DESC_TYPE_I_FORMAT(2, 16),
    TUD_AUDIO_DESC_STD_AS_ISO_EP(0x81, TUSB_XFER_ISOCHRONOUS |
        TUSB_ISO_EP_ATT_SYNCHRONOUS | TUSB_ISO_EP_ATT_DATA, AUDIO_PACKET_BYTES, 1),
    TUD_AUDIO_DESC_CS_AS_ISO_EP(AUDIO_CS_AS_ISO_DATA_EP_ATT_NON_MAX_PACKETS_OK,
        0, AUDIO_CS_AS_ISO_DATA_EP_LOCK_DELAY_UNIT_UNDEFINED, 0),
    9, TUSB_DESC_INTERFACE, USB_AUDIO_LINK_INTERFACE, 0, 1, TUSB_CLASS_VENDOR_SPECIFIC,
        USB_AUDIO_LINK_SUBCLASS, USB_AUDIO_LINK_PROTOCOL, 4,
    7, TUSB_DESC_ENDPOINT, USB_AUDIO_LINK_OUT, TUSB_XFER_BULK,
        U16_TO_U8S_LE(USB_AUDIO_LINK_MAX_PACKET), 0,
#ifdef ESP_PLATFORM
    TUD_AUDIO_DESC_IAD(USB_SPEAKER_CONTROL_INTERFACE, 2, USB_SPEAKER_STRING),
    TUD_AUDIO_DESC_STD_AC(USB_SPEAKER_CONTROL_INTERFACE, 0, USB_SPEAKER_STRING),
    TUD_AUDIO_DESC_CS_AC(0x0200, AUDIO_FUNC_DESKTOP_SPEAKER,
        TUD_AUDIO_DESC_CLK_SRC_LEN + TUD_AUDIO_DESC_INPUT_TERM_LEN +
        TUD_AUDIO_DESC_OUTPUT_TERM_LEN, 0),
    TUD_AUDIO_DESC_CLK_SRC(4, AUDIO_CLOCK_SOURCE_ATT_INT_FIX_CLK |
        AUDIO_CLOCK_SOURCE_ATT_CLK_SYC_SOF,
        (AUDIO_CTRL_R << AUDIO_CLOCK_SOURCE_CTRL_CLK_FRQ_POS) |
        (AUDIO_CTRL_R << AUDIO_CLOCK_SOURCE_CTRL_CLK_VAL_POS), 1, 0),
    TUD_AUDIO_DESC_INPUT_TERM(1, AUDIO_TERM_TYPE_USB_STREAMING, 0, 4, 1,
        AUDIO_CHANNEL_CONFIG_NON_PREDEFINED, 0, 0, 0),
    TUD_AUDIO_DESC_OUTPUT_TERM(3, AUDIO_TERM_TYPE_OUT_GENERIC_SPEAKER, 0, 1, 4, 0, USB_SPEAKER_STRING),
    TUD_AUDIO_DESC_STD_AS_INT(USB_SPEAKER_STREAM_INTERFACE, 0, 0, 0),
    TUD_AUDIO_DESC_STD_AS_INT(USB_SPEAKER_STREAM_INTERFACE, 1, 1, 0),
    TUD_AUDIO_DESC_CS_AS_INT(1, 0, AUDIO_FORMAT_TYPE_I, AUDIO_DATA_FORMAT_TYPE_I_PCM,
        1, AUDIO_CHANNEL_CONFIG_NON_PREDEFINED, 0),
    TUD_AUDIO_DESC_TYPE_I_FORMAT(2, 16),
    TUD_AUDIO_DESC_STD_AS_ISO_EP(USB_SPEAKER_OUT, TUSB_XFER_ISOCHRONOUS |
        TUSB_ISO_EP_ATT_SYNCHRONOUS | TUSB_ISO_EP_ATT_DATA, AUDIO_SPEAKER_PACKET_BYTES, 1),
    TUD_AUDIO_DESC_CS_AS_ISO_EP(AUDIO_CS_AS_ISO_DATA_EP_ATT_NON_MAX_PACKETS_OK,
        0, AUDIO_CS_AS_ISO_DATA_EP_LOCK_DELAY_UNIT_UNDEFINED, 0),
#endif
};

#ifdef ESP_PLATFORM
_Static_assert(sizeof(configuration) == CONFIG_TOTAL_BYTES + SPEAKER_DESCRIPTOR_BYTES,
               "USB configuration length mismatch");
#else
_Static_assert(sizeof(configuration) == CONFIG_TOTAL_BYTES,
               "USB configuration length mismatch");
#endif

const uint8_t *tud_descriptor_device_cb(void)
{
    const audio_source_t source = usb_microphone_source();
    const uint32_t rate = usb_microphone_rate();
    const uint8_t rate_index = rate == 48000 ? 3 : rate == 32000 ? 2 : rate == 24000 ? 1 : 0;
    const uint16_t version = usb_microphone_channels() == 2 ? 0x0130 : 0x0120;
    device.bcdDevice = version + (source == AUDIO_SOURCE_SPEAKER ? 8 : 4 * source + rate_index);
    return (const uint8_t *)&device;
}

const uint8_t *tud_descriptor_configuration_cb(uint8_t index)
{
    (void)index;
    const uint8_t channels = usb_microphone_channels();
    const uint8_t channel_map = channels == 2 ? AUDIO_CHANNEL_CONFIG_FRONT_LEFT | AUDIO_CHANNEL_CONFIG_FRONT_RIGHT : 0;
    const size_t input_terminal = TUD_CONFIG_DESC_LEN + TUD_AUDIO_DESC_IAD_LEN + TUD_AUDIO_DESC_STD_AC_LEN +
        TUD_AUDIO_DESC_CS_AC_LEN + TUD_AUDIO_DESC_CLK_SRC_LEN;
    const size_t streaming = input_terminal + TUD_AUDIO_DESC_INPUT_TERM_LEN + TUD_AUDIO_DESC_OUTPUT_TERM_LEN +
        2 * TUD_AUDIO_DESC_STD_AS_INT_LEN;
    configuration[input_terminal + offsetof(audio_desc_input_terminal_t, bNrChannels)] = channels;
    configuration[input_terminal + offsetof(audio_desc_input_terminal_t, bmChannelConfig)] = channel_map;
    configuration[streaming + offsetof(audio_desc_cs_as_interface_t, bNrChannels)] = channels;
    configuration[streaming + offsetof(audio_desc_cs_as_interface_t, bmChannelConfig)] = channel_map;
    const size_t packet_size_offset = TUD_CONFIG_DESC_LEN + MIC_DESCRIPTOR_BYTES -
        TUD_AUDIO_DESC_CS_AS_ISO_EP_LEN - TUD_AUDIO_DESC_STD_AS_ISO_EP_LEN + 4;
    configuration[packet_size_offset] = usb_microphone_rate() * channels * 2u / 1000u;
#ifdef ESP_PLATFORM
    // Keep the WebUSB interface number fixed and expose the tail only in speaker mode.
    const bool speaker = usb_microphone_source_ready(AUDIO_SOURCE_SPEAKER);
    const uint16_t total = speaker ? sizeof(configuration) : CONFIG_TOTAL_BYTES;
    configuration[2] = TU_U16_LOW(total);
    configuration[3] = TU_U16_HIGH(total);
    configuration[4] = speaker ? 5 : 3;
#endif
    return configuration;
}

const uint16_t *tud_descriptor_string_cb(uint8_t index, uint16_t langid)
{
    (void)langid;
    static uint16_t descriptor[40];
    if (index == 0) {
        descriptor[0] = (TUSB_DESC_STRING << 8) | 4;
        descriptor[1] = 0x0409;
        return descriptor;
    }
    const device_identity_t *identity = device_identity();
    const char *strings[] = {
        "", "MicBridge", identity->microphone_name, identity->serial, "MicBridge USB",
#ifdef ESP_PLATFORM
        [USB_SPEAKER_STRING] = identity->speaker_name,
#endif
    };
    if (index >= sizeof(strings) / sizeof(strings[0])) {
        return NULL;
    }
    const size_t length = strlen(strings[index]);
    for (size_t i = 0; i < length; ++i) {
        descriptor[i + 1] = (uint8_t)strings[index][i];
    }
    descriptor[0] = (TUSB_DESC_STRING << 8) | (2 * length + 2);
    return descriptor;
}

bool tud_audio_get_req_entity_cb(uint8_t rhport, const tusb_control_request_t *request)
{
    const uint8_t interface = TU_U16_LOW(request->wIndex);
    bool clock_interface = interface == 0;
#ifdef ESP_PLATFORM
    clock_interface |= interface == USB_SPEAKER_CONTROL_INTERFACE &&
        usb_microphone_source_ready(AUDIO_SOURCE_SPEAKER);
#endif
    if (TU_U16_HIGH(request->wIndex) != 4 || !clock_interface ||
        TU_U16_LOW(request->wValue) != 0) {
        return false;
    }
    const uint8_t control = TU_U16_HIGH(request->wValue);
    if (control == AUDIO_CS_CTRL_SAM_FREQ) {
        if (request->bRequest == AUDIO_CS_REQ_CUR) {
            const uint32_t rate = usb_microphone_rate();
            return tud_audio_buffer_and_schedule_control_xfer(rhport, request,
                                                               (void *)&rate, sizeof(rate));
        }
        if (request->bRequest == AUDIO_CS_REQ_RANGE) {
            const uint32_t rate = usb_microphone_rate();
            const audio_control_range_4_n_t(1) range = {
                .wNumSubRanges = 1,
                .subrange = {{.bMin = rate, .bMax = rate, .bRes = 0}},
            };
            return tud_audio_buffer_and_schedule_control_xfer(rhport, request,
                                                               (void *)&range, sizeof(range));
        }
    }
    if (control == AUDIO_CS_CTRL_CLK_VALID && request->bRequest == AUDIO_CS_REQ_CUR) {
        const uint8_t valid = 1;
        return tud_audio_buffer_and_schedule_control_xfer(rhport, request,
                                                           (void *)&valid, sizeof(valid));
    }
    return false;
}
