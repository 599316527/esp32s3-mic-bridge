#include "offline_audio.h"
#include "offline_opus.h"

#include <string.h>

#define RECORD_MAGIC UINT32_C(0x4d424131)

typedef struct {
    uint32_t magic;
    uint32_t format;
    uint32_t bytes;
    uint32_t check;
} audio_record_t;

static offline_flash_t storage;
static uint32_t used;
static uint32_t received;
static uint32_t total;
static uint32_t write_format;
static uint32_t erase_end;
static uint8_t page[OFFLINE_PAGE];
static uint32_t track;
static uint32_t position;
static bool playing;
static struct {
    uint32_t next;
    uint32_t ready[2];
    bool pending;
} opus_playback;

static void reset_decoder(bool wait)
{
    if (wait && opus_playback.pending) {
        offline_opus_wait();
        opus_playback.pending = false;
    }
    opus_playback.next = UINT32_MAX;
    opus_playback.ready[0] = opus_playback.ready[1] = UINT32_MAX;
}

static uint32_t read32(const uint8_t *data)
{
    return data[0] | (uint32_t)data[1] << 8 | (uint32_t)data[2] << 16 | (uint32_t)data[3] << 24;
}

static bool valid_size(uint32_t format, uint32_t bytes)
{
    const uint32_t pcm = format & ~OFFLINE_FORMAT_OPUS;
    if (!stream_core_valid_format(pcm) || !bytes) return false;
    const uint32_t channels = AUDIO_FORMAT_CHANNELS(pcm);
    if (!(format & OFFLINE_FORMAT_OPUS)) return bytes % (2u * channels) == 0;
    return bytes > OFFLINE_OPUS_HEADER && (bytes - OFFLINE_OPUS_HEADER) % OFFLINE_OPUS_PACKET(channels) == 0;
}

static bool valid_opus_header(audio_record_t record, const uint8_t *data)
{
    if (!(record.format & OFFLINE_FORMAT_OPUS)) return true;
    const uint32_t format = record.format & ~OFFLINE_FORMAT_OPUS;
    const uint32_t pre_skip = read32(data);
    const uint32_t frames = read32(data + 4);
    const uint32_t packets = (record.bytes - OFFLINE_OPUS_HEADER) / OFFLINE_OPUS_PACKET(AUDIO_FORMAT_CHANNELS(format));
    return pre_skip < OFFLINE_OPUS_FRAME && frames && frames <= packets * OFFLINE_OPUS_FRAME - pre_skip &&
           frames + pre_skip > (packets - 1) * OFFLINE_OPUS_FRAME;
}

static uint32_t footprint(uint32_t bytes)
{
    return (bytes + OFFLINE_PAGE + OFFLINE_SECTOR - 1) & ~(OFFLINE_SECTOR - 1);
}

static uint32_t record_check(audio_record_t record)
{
    return (record.magic ^ (record.format * 16777619u)) * 16777619u ^ record.bytes;
}

static audio_record_t record_at(uint32_t offset)
{
    audio_record_t record;
    memcpy(&record, storage.flash + offset, sizeof(record));
    return record;
}

void offline_audio_init(offline_flash_t flash)
{
    storage = flash;
    used = track = position = 0;
    playing = false;
    reset_decoder(true);
    offline_audio_abort();
    while (used < storage.capacity) {
        const audio_record_t record = record_at(used);
        if (record.magic != RECORD_MAGIC || record.check != record_check(record) ||
            !valid_size(record.format, record.bytes) ||
            record.bytes > storage.capacity - used - OFFLINE_PAGE ||
            !valid_opus_header(record, storage.flash + used + OFFLINE_PAGE)) break;
        used += footprint(record.bytes);
    }
}

offline_status_t offline_audio_status(void)
{
    return (offline_status_t){ .capacity = storage.capacity, .used = used,
                              .received = received, .total = total };
}

uint32_t offline_audio_segment_size(uint32_t offset)
{
    if (offset >= used) return 0;
    const audio_record_t record = record_at(offset);
    if (record.magic != RECORD_MAGIC || record.check != record_check(record) ||
        record.bytes == 0 || record.bytes > used - offset - OFFLINE_PAGE) return 0;
    return footprint(record.bytes);
}

uint32_t offline_audio_segment_ms(uint32_t offset)
{
    const audio_record_t record = record_at(offset);
    if (record.format & OFFLINE_FORMAT_OPUS) return read32(storage.flash + offset + OFFLINE_PAGE + 4) / 48u;
    const uint32_t frames = record.bytes / (2u * AUDIO_FORMAT_CHANNELS(record.format));
    return (uint32_t)((uint64_t)frames * 1000u / AUDIO_FORMAT_RATE(record.format));
}

stream_result_t offline_audio_begin(uint32_t format, uint32_t bytes, bool replace)
{
    if (total || playing) return STREAM_CONFLICT;
    if (!valid_size(format, bytes) || ((format & OFFLINE_FORMAT_OPUS) && !offline_opus_supported())) {
        return STREAM_INVALID;
    }
    const uint32_t available = storage.capacity - (replace ? 0 : used);
    if (available <= OFFLINE_PAGE || bytes > available - OFFLINE_PAGE) {
        return STREAM_FULL;
    }
    reset_decoder(true);
    if (replace) {
        if (!storage.erase(0)) return STREAM_INVALID;
        used = track = position = 0;
    }
    total = bytes;
    write_format = format;
    erase_end = replace ? OFFLINE_SECTOR : used;
    memset(page, 0xff, sizeof(page));
    return STREAM_OK;
}

stream_result_t offline_audio_append(uint32_t offset, const uint8_t *data, size_t size)
{
    if (!total) return STREAM_CONFLICT;
    if (offset != received || !size || size > total - received) return STREAM_INVALID;
    while (size) {
        const uint32_t in_page = received % OFFLINE_PAGE;
        const uint32_t space = OFFLINE_PAGE - in_page;
        const uint32_t count = size < space ? size : space;
        const uint32_t dest = used + OFFLINE_PAGE + received - in_page;
        if (dest >= erase_end) {
            if (!storage.erase(erase_end)) {
                offline_audio_abort();
                return STREAM_INVALID;
            }
            erase_end += OFFLINE_SECTOR;
        }
        memcpy(page + in_page, data, count);
        received += count;
        if (count == space || received == total) {
            if (!storage.program(dest, page)) {
                offline_audio_abort();
                return STREAM_INVALID;
            }
            memset(page, 0xff, sizeof(page));
        }
        data += count;
        size -= count;
    }
    return STREAM_OK;
}

stream_result_t offline_audio_finish(void)
{
    if (!total || received != total) return STREAM_CONFLICT;
    audio_record_t record = { .magic = RECORD_MAGIC, .format = write_format, .bytes = total };
    if (!valid_opus_header(record, storage.flash + used + OFFLINE_PAGE)) {
        offline_audio_abort();
        return STREAM_INVALID;
    }
    record.check = record_check(record);
    const uint32_t end = used + footprint(total);
    if (end < storage.capacity && record_at(end).magic == RECORD_MAGIC && !storage.erase(end)) {
        offline_audio_abort();
        return STREAM_INVALID;
    }
    memcpy(page, &record, sizeof(record));
    if (!storage.program(used, page)) {
        offline_audio_abort();
        return STREAM_INVALID;
    }
    used = end;
    offline_audio_abort();
    return STREAM_OK;
}

void offline_audio_abort(void)
{
    received = total = 0;
}

bool offline_audio_toggle(void)
{
    if (used && !total) playing = !playing;
    return playing;
}

void offline_audio_pause(void)
{
    playing = false;
    reset_decoder(true);
}

bool offline_audio_is_playing(void)
{
    return playing;
}

uint32_t offline_audio_format(void)
{
    return used ? record_at(track).format & ~OFFLINE_FORMAT_OPUS : 0;
}

static size_t render_opus(audio_record_t record, uint32_t format, const uint8_t *payload, uint8_t *output, size_t size,
                          uint32_t *end)
{
    const uint32_t channels = AUDIO_FORMAT_CHANNELS(format);
    const uint32_t rate = AUDIO_FORMAT_RATE(format);
    const uint32_t frame_bytes = 2u * channels;
    const uint32_t packet_bytes = OFFLINE_OPUS_PACKET(channels);
    const uint32_t pcm_bytes = rate / 50u * frame_bytes;
    const uint32_t skip = (read32(payload) * rate / 48000u) * frame_bytes;
    *end = (uint32_t)(((uint64_t)read32(payload + 4) * rate + 47999u) / 48000u) * frame_bytes;
    if (!offline_opus_supported()) return *end - position < size ? *end - position : size;
    const uint32_t offset = position + skip;
    const uint32_t current = offset / pcm_bytes;
    const uint32_t in_packet = offset % pcm_bytes;
    const unsigned slot = current & 1u;
    if (opus_playback.pending && offline_opus_ready()) {
        if (opus_playback.next != UINT32_MAX) {
            const uint32_t packet = opus_playback.next - 1;
            opus_playback.ready[packet & 1u] = packet;
        }
        opus_playback.pending = false;
    }
    const bool restart = opus_playback.next == UINT32_MAX;
    const uint32_t next = restart ? current : opus_playback.next;
    if (!opus_playback.pending && next <= current + 1 && next < (record.bytes - OFFLINE_OPUS_HEADER) / packet_bytes) {
        const unsigned write_slot = next & 1u;
        opus_playback.ready[write_slot] = UINT32_MAX;
        offline_opus_decode(payload + OFFLINE_OPUS_HEADER + next * packet_bytes, format, write_slot, restart);
        opus_playback.next = next + 1;
        opus_playback.pending = true;
    }
    if (opus_playback.ready[slot] != current) return 0;
    size_t count = *end - position;
    if (count > pcm_bytes - in_packet) count = pcm_bytes - in_packet;
    if (count > size) count = size;
    memcpy(output, offline_opus_samples(slot) + in_packet, count);
    return count;
}

void offline_audio_render(uint32_t format, uint8_t *output, size_t size)
{
    memset(output, 0, size);
    if (!playing) return;
    while (size) {
        const audio_record_t record = record_at(track);
        if ((record.format & ~OFFLINE_FORMAT_OPUS) != format) return;
        const uint8_t *payload = storage.flash + track + OFFLINE_PAGE;
        uint32_t end = record.bytes;
        size_t count;
        if (record.format & OFFLINE_FORMAT_OPUS) {
            count = render_opus(record, format, payload, output, size, &end);
            if (!count && position != end) return;
        } else {
            const size_t remaining = end - position;
            count = remaining < size ? remaining : size;
            memcpy(output, payload + position, count);
        }
        position += count;
        output += count;
        size -= count;
        if (position == end) {
            track += footprint(record.bytes);
            if (track == used) track = 0;
            position = 0;
            reset_decoder(false);
        }
    }
}
