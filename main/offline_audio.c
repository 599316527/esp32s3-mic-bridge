#include "offline_audio.h"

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
    offline_audio_abort();
    while (used < storage.capacity) {
        const audio_record_t record = record_at(used);
        if (record.magic != RECORD_MAGIC || record.check != record_check(record) ||
            !stream_core_valid_format(record.format) || record.bytes == 0 ||
            record.bytes > storage.capacity - used - OFFLINE_PAGE ||
            record.bytes % (2u * AUDIO_FORMAT_CHANNELS(record.format))) break;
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

stream_result_t offline_audio_begin(uint32_t format, uint32_t bytes, bool replace)
{
    if (total || playing) return STREAM_CONFLICT;
    if (!stream_core_valid_format(format) || !bytes || bytes % (2u * AUDIO_FORMAT_CHANNELS(format))) {
        return STREAM_INVALID;
    }
    const uint32_t available = storage.capacity - (replace ? 0 : used);
    if (available <= OFFLINE_PAGE || bytes > available - OFFLINE_PAGE) {
        return STREAM_FULL;
    }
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
}

bool offline_audio_is_playing(void)
{
    return playing;
}

uint32_t offline_audio_format(void)
{
    return used ? record_at(track).format : 0;
}

void offline_audio_render(uint32_t format, uint8_t *output, size_t size)
{
    memset(output, 0, size);
    if (!playing) return;
    while (size) {
        const audio_record_t record = record_at(track);
        if (record.format != format) return;
        const size_t remaining = record.bytes - position;
        const size_t count = remaining < size ? remaining : size;
        memcpy(output, storage.flash + track + OFFLINE_PAGE + position, count);
        position += count;
        output += count;
        size -= count;
        if (position == record.bytes) {
            track += footprint(record.bytes);
            if (track == used) track = 0;
            position = 0;
        }
    }
}
