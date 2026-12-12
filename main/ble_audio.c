#include "ble_audio.h"

#include <assert.h>
#include <string.h>
#include "audio_protocol.h"
#include "device_identity.h"
#include "esp_app_desc.h"
#include "esp_log.h"
#include "host/ble_att.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"
#include "usb_microphone.h"

static const char *TAG = "ble_audio";
static uint8_t address_type;
static stream_result_t last_result;
static struct ble_npl_callout link_timer;
static struct ble_npl_callout audio_ack_timer;
static uint16_t link_handle;
static uint16_t audio_ack_handle;
static bool audio_ack_subscribed;
static unsigned link_step;

#define LINK_TUNING_STEP_MS 250u
#define AUDIO_ACK_INTERVAL_MS 15u
#define AUDIO_UUID(id) BLE_UUID128_INIT(0x12, 0xed, 0x2b, 0x61, 0x7b, 0x8a, \
    0x46, 0xae, 0x33, 0x4b, 0x40, 0x0c, id, 0x00, 0xb9, 0x83)
static const ble_uuid128_t service_uuid = AUDIO_UUID(1);
static const ble_uuid128_t control_uuid = AUDIO_UUID(2);
static const ble_uuid128_t data_uuid = AUDIO_UUID(3);
static const ble_uuid128_t status_uuid = AUDIO_UUID(4);
static const ble_uuid128_t version_uuid = AUDIO_UUID(5);
static const ble_uuid128_t name_uuid = AUDIO_UUID(6);
static const ble_uuid128_t restart_uuid = AUDIO_UUID(7);
static const ble_uuid128_t stream_request_uuid = AUDIO_UUID(8);
static const ble_uuid128_t profile_uuid = AUDIO_UUID(9);
static const ble_uuid128_t audio_ack_uuid = AUDIO_UUID(10);
static const ble_uuid128_t audio_channels_uuid = AUDIO_UUID(11);
static const ble_uuid128_t store_uuid = AUDIO_UUID(12);
static const ble_uuid128_t store_segments_uuid = AUDIO_UUID(13);
#if CONFIG_MICBRIDGE_STICKS3
static const ble_uuid128_t next_track_uuid = AUDIO_UUID(14);
#endif

static int access_store_segments(uint16_t connection, uint16_t handle,
                                 struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    (void)arg;
    static uint16_t sector;
    if (ctxt->op == BLE_GATT_ACCESS_OP_READ_CHR) {
        uint8_t value[OFFLINE_SEGMENTS_SIZE];
        const size_t length = audio_protocol_store_segments(sector, value);
        return os_mbuf_append(ctxt->om, value, length) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
    }
    uint8_t offset[2];
    uint16_t length;
    if (ble_hs_mbuf_to_flat(ctxt->om, offset, sizeof(offset), &length) != 0 || length != sizeof(offset)) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    sector = offset[0] | (uint16_t)offset[1] << 8;
    return 0;
}

static int access_store(uint16_t connection, uint16_t handle,
                        struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    (void)arg;
    uint8_t value[512];
    if (ctxt->op == BLE_GATT_ACCESS_OP_READ_CHR) {
        audio_protocol_store_status(AUDIO_SOURCE_BLE, value);
        return os_mbuf_append(ctxt->om, value, OFFLINE_STATUS_SIZE) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
    }
    uint16_t length;
    if (ble_hs_mbuf_to_flat(ctxt->om, value, sizeof(value), &length) != 0 || !length) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    if (value[0] == OFFLINE_DATA) {
        if (length <= 5) return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
        const stream_result_t result = audio_protocol_store_data(AUDIO_SOURCE_BLE,
            audio_protocol_read32(value + 1), value + 5, length - 5);
        return result == STREAM_OK ? 0 : BLE_ATT_ERR_UNLIKELY;
    }
    audio_protocol_store_command(AUDIO_SOURCE_BLE, value, length);
    return 0;
}

static int access_stream_request(uint16_t connection, uint16_t handle,
                                 struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    (void)arg;
    uint8_t value = audio_protocol_stream_requests(AUDIO_SOURCE_BLE);
#if CONFIG_MICBRIDGE_STICKS3
    if (arg) value = audio_protocol_next_track_requests(AUDIO_SOURCE_BLE);
#endif
    return os_mbuf_append(ctxt->om, &value, sizeof(value)) == 0 ?
           0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static int access_restart(uint16_t connection, uint16_t handle,
                          struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    (void)arg;
    uint8_t command;
    uint16_t length;
    if (ble_hs_mbuf_to_flat(ctxt->om, &command, sizeof(command), &length) != 0 || length != 1) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    if (command != 1) return BLE_ATT_ERR_UNLIKELY;
    audio_protocol_request_restart();
    return 0;
}

static int access_name(uint16_t connection, uint16_t handle,
                       struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    (void)arg;
    uint8_t value[DEVICE_NAME_INFO_MAX];
    if (ctxt->op == BLE_GATT_ACCESS_OP_READ_CHR) {
        const size_t length = device_name_info(value);
        if (length == 0) return 0;
        return os_mbuf_append(ctxt->om, value, length) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
    }
    uint16_t length;
    if (ble_hs_mbuf_to_flat(ctxt->om, value, DEVICE_SUFFIX_MAX, &length) != 0) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    return audio_protocol_rename(value, length) ? 0 : BLE_ATT_ERR_UNLIKELY;
}

static int access_version(uint16_t connection, uint16_t handle,
                          struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    (void)arg;
    const char *version = esp_app_get_description()->version;
    return os_mbuf_append(ctxt->om, version, strlen(version)) == 0 ?
           0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static void encode_status(uint16_t connection, uint8_t value[AUDIO_STATUS_SIZE])
{
    const uint16_t mtu = ble_att_mtu(connection);
    const bool mtu_ready = mtu > BLE_ATT_MTU_DFLT || link_step >= 3;
    const bool ready = mtu_ready && usb_microphone_source_ready(AUDIO_SOURCE_BLE);
    audio_protocol_status(value, last_result, mtu, ready, AUDIO_SOURCE_BLE);
}

static void notify_audio_ack(struct ble_npl_event *event)
{
    (void)event;
    if (!audio_ack_subscribed || ble_att_mtu(link_handle) < AUDIO_STATUS_SIZE + 3) return;
    uint8_t value[AUDIO_STATUS_SIZE];
    encode_status(link_handle, value);
    struct os_mbuf *packet = ble_hs_mbuf_from_flat(value, sizeof(value));
    if (packet) ble_gatts_notify_custom(link_handle, audio_ack_handle, packet);
}

static int access_status(uint16_t connection, uint16_t handle,
                         struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)handle;
    (void)arg;
    uint8_t value[AUDIO_STATUS_SIZE];
    encode_status(connection, value);
    return os_mbuf_append(ctxt->om, value, sizeof(value)) == 0 ?
           0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static int access_profile(uint16_t connection, uint16_t handle,
                          struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    (void)arg;
    uint8_t value[AUDIO_PROFILE_SIZE];
    audio_protocol_profile(value, AUDIO_SOURCE_BLE);
    return os_mbuf_append(ctxt->om, value, sizeof(value)) == 0 ?
           0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static int access_write(uint16_t connection, uint16_t handle,
                        struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    uint8_t value[512];
    uint16_t size;
    if (ble_hs_mbuf_to_flat(ctxt->om, value, sizeof(value), &size) != 0) {
        last_result = STREAM_INVALID;
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    stream_result_t result = STREAM_INVALID;
    if (arg == &data_uuid) {
        if (size >= 8) result = audio_stream_append(AUDIO_SOURCE_BLE,
            audio_protocol_read32(value), audio_protocol_read32(value + 4), value + 8, size - 8);
    } else if (size == 5) {
        result = audio_stream_command(AUDIO_SOURCE_BLE, value[0], audio_protocol_read32(value + 1));
    }
    last_result = result;
    if (arg == &data_uuid && audio_ack_subscribed && !ble_npl_callout_is_active(&audio_ack_timer)) {
        ble_npl_callout_reset(&audio_ack_timer, ble_npl_time_ms_to_ticks32(AUDIO_ACK_INTERVAL_MS));
    }
    return result == STREAM_OK ? 0 : BLE_ATT_ERR_UNLIKELY;
}

static int access_channels(uint16_t connection, uint16_t handle,
                           struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)connection;
    (void)handle;
    (void)arg;
    const uint8_t channels = AUDIO_FORMAT_CHANNELS(audio_stream_format(AUDIO_SOURCE_BLE));
    return os_mbuf_append(ctxt->om, &channels, sizeof(channels)) == 0 ?
           0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static const struct ble_gatt_svc_def services[] = {{
    .type = BLE_GATT_SVC_TYPE_PRIMARY,
    .uuid = &service_uuid.u,
    .characteristics = (struct ble_gatt_chr_def[]) {{
        .uuid = &control_uuid.u, .access_cb = access_write,
        .flags = BLE_GATT_CHR_F_WRITE,
    }, {
        .uuid = &data_uuid.u, .access_cb = access_write,
        .arg = (void *)&data_uuid, .flags = BLE_GATT_CHR_F_WRITE_NO_RSP,
    }, {
        .uuid = &status_uuid.u, .access_cb = access_status,
        .flags = BLE_GATT_CHR_F_READ,
    }, {
        .uuid = &version_uuid.u, .access_cb = access_version,
        .flags = BLE_GATT_CHR_F_READ,
    }, {
        .uuid = &name_uuid.u, .access_cb = access_name,
        .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_WRITE,
    }, {
        .uuid = &restart_uuid.u, .access_cb = access_restart,
        .flags = BLE_GATT_CHR_F_WRITE,
    }, {
        .uuid = &stream_request_uuid.u, .access_cb = access_stream_request,
        .flags = BLE_GATT_CHR_F_READ,
    }, {
        .uuid = &profile_uuid.u, .access_cb = access_profile,
        .flags = BLE_GATT_CHR_F_READ,
    }, {
        .uuid = &audio_ack_uuid.u, .access_cb = access_status,
        .val_handle = &audio_ack_handle, .flags = BLE_GATT_CHR_F_NOTIFY,
    }, {
        .uuid = &audio_channels_uuid.u, .access_cb = access_channels,
        .flags = BLE_GATT_CHR_F_READ,
    }, {
        .uuid = &store_uuid.u, .access_cb = access_store,
        .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_WRITE,
    }, {
        .uuid = &store_segments_uuid.u, .access_cb = access_store_segments,
        .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_WRITE,
#if CONFIG_MICBRIDGE_STICKS3
    }, {
        .uuid = &next_track_uuid.u, .access_cb = access_stream_request,
        .arg = (void *)&next_track_uuid, .flags = BLE_GATT_CHR_F_READ,
#endif
    }, {0}},
}, {0}};

static void advertise(void);

static void configure_link(struct ble_npl_event *event)
{
    (void)event;
    switch (link_step++) {
    case 0:
        ESP_LOGI(TAG, "request data length: %d", ble_gap_set_data_len(link_handle, 251, 2120));
        break;
    case 1:
        ESP_LOGI(TAG, "request 2M PHY: %d", ble_gap_set_prefered_le_phy(link_handle,
            BLE_HCI_LE_PHY_2M_PREF_MASK, BLE_HCI_LE_PHY_2M_PREF_MASK, 0));
        break;
    case 2: {
        const struct ble_gap_upd_params params = {
            .itvl_min = 12, .itvl_max = 12, .latency = 0,
            .supervision_timeout = 400,
        };
        ESP_LOGI(TAG, "request interval: %d", ble_gap_update_params(link_handle, &params));
        break;
    }
    default: return;
    }
    if (link_step < 3) ble_npl_callout_reset(&link_timer, ble_npl_time_ms_to_ticks32(LINK_TUNING_STEP_MS));
}

static int gap_event(struct ble_gap_event *event, void *arg)
{
    (void)arg;
    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status != 0) {
            advertise();
            break;
        }
        ESP_LOGI(TAG, "connected handle=%u", event->connect.conn_handle);
        audio_stream_set_connected(AUDIO_SOURCE_BLE, true);
        audio_stream_select_source(AUDIO_SOURCE_BLE);
        link_handle = event->connect.conn_handle;
        link_step = 0;
        ble_npl_callout_reset(&link_timer, ble_npl_time_ms_to_ticks32(LINK_TUNING_STEP_MS));
        break;
    case BLE_GAP_EVENT_DISCONNECT:
        ESP_LOGI(TAG, "disconnected reason=%d", event->disconnect.reason);
        audio_stream_set_connected(AUDIO_SOURCE_BLE, false);
        ble_npl_callout_stop(&link_timer);
        audio_ack_subscribed = false;
        ble_npl_callout_stop(&audio_ack_timer);
        advertise();
        break;
    case BLE_GAP_EVENT_MTU:
        ESP_LOGI(TAG, "MTU=%u", event->mtu.value);
        break;
    case BLE_GAP_EVENT_SUBSCRIBE:
        if (event->subscribe.attr_handle == audio_ack_handle) {
            audio_ack_subscribed = event->subscribe.cur_notify != 0;
        }
        break;
    case BLE_GAP_EVENT_DATA_LEN_CHG:
        ESP_LOGI(TAG, "data length tx=%u rx=%u", event->data_len_chg.max_tx_octets,
                 event->data_len_chg.max_rx_octets);
        break;
    case BLE_GAP_EVENT_CONN_UPDATE: {
        struct ble_gap_conn_desc desc;
        if (ble_gap_conn_find(event->conn_update.conn_handle, &desc) == 0) {
            ESP_LOGI(TAG, "interval=%u x 1.25 ms", desc.conn_itvl);
        }
        break;
    }
    case BLE_GAP_EVENT_PHY_UPDATE_COMPLETE:
        ESP_LOGI(TAG, "PHY tx=%u rx=%u status=%u", event->phy_updated.tx_phy,
                 event->phy_updated.rx_phy, event->phy_updated.status);
        break;
    case BLE_GAP_EVENT_ADV_COMPLETE:
        advertise();
        break;
    default: break;
    }
    return 0;
}

static void advertise(void)
{
    struct ble_hs_adv_fields fields = {
        .flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP,
        .uuids128 = (ble_uuid128_t *)&service_uuid,
        .num_uuids128 = 1, .uuids128_is_complete = 1,
    };
    int rc = ble_gap_adv_set_fields(&fields);
    assert(rc == 0);
    const char *name = ble_svc_gap_device_name();
    fields = (struct ble_hs_adv_fields) {
        .name = (uint8_t *)name, .name_len = strlen(name), .name_is_complete = 1,
    };
    rc = ble_gap_adv_rsp_set_fields(&fields);
    assert(rc == 0);
    const struct ble_gap_adv_params params = {
        .conn_mode = BLE_GAP_CONN_MODE_UND, .disc_mode = BLE_GAP_DISC_MODE_GEN,
    };
    rc = ble_gap_adv_start(address_type, NULL, BLE_HS_FOREVER, &params, gap_event, NULL);
    assert(rc == 0);
}

static void on_sync(void)
{
    const int rc = ble_hs_id_infer_auto(0, &address_type);
    assert(rc == 0);
    advertise();
}

static void host_task(void *arg)
{
    (void)arg;
    nimble_port_run();
    nimble_port_freertos_deinit();
}

esp_err_t ble_audio_init(void)
{
    ESP_ERROR_CHECK(nimble_port_init());
    ble_svc_gap_init();
    ble_svc_gatt_init();
    int rc = ble_gatts_count_cfg(services);
    assert(rc == 0);
    rc = ble_gatts_add_svcs(services);
    assert(rc == 0);
    rc = ble_svc_gap_device_name_set(device_identity()->bluetooth_name);
    assert(rc == 0);
    ble_hs_cfg.sync_cb = on_sync;
    ble_npl_callout_init(&link_timer, nimble_port_get_dflt_eventq(), configure_link, NULL);
    ble_npl_callout_init(&audio_ack_timer, nimble_port_get_dflt_eventq(), notify_audio_ack, NULL);
    nimble_port_freertos_init(host_task);
    return ESP_OK;
}
