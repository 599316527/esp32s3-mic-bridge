#include "offline_audio.h"
#include "offline_opus.h"

#include <string.h>

#define RECORD_MAGIC UINT32_C(0x4d424131)
#define INDEX_MAGIC UINT32_C(0x4d424931)
#define INDEX_SLOT_BYTES (OFFLINE_INDEX_BYTES / 2)
#define MAX_SECTORS ((INDEX_SLOT_BYTES - OFFLINE_PAGE) / sizeof(uint16_t))

typedef struct {
    uint32_t magic;
    uint32_t format;
    uint32_t bytes;
    uint32_t check;
} audio_record_t;

typedef struct {
    uint32_t check;
    uint8_t length;
    uint8_t bytes[OFFLINE_NAME_BYTES];
} audio_name_t;

typedef struct {
    uint32_t magic;
    uint32_t revision;
    uint32_t count;
    uint32_t check;
} audio_index_t;

_Static_assert(sizeof(audio_record_t) + sizeof(audio_name_t) <= OFFLINE_PAGE, "Offline metadata must fit in the header page");

static offline_flash_t storage;
static uint32_t used;
static uint32_t received;
static uint32_t total;
static uint32_t write_format;
static uint32_t erase_end;
static uint32_t revision;
static uint16_t sectors[MAX_SECTORS];
static uint8_t opus_packet[OFFLINE_OPUS_PACKET(2)];
static audio_name_t write_name;
static uint8_t page[OFFLINE_PAGE];
static uint32_t track;
static uint32_t position;
static uint32_t track_index;
static uint32_t track_count;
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

static uint32_t hash_bytes(uint32_t hash, const void *value, size_t length)
{
    const uint8_t *bytes = value;
    for (size_t i = 0; i < length; ++i) hash = (hash ^ bytes[i]) * UINT32_C(16777619);
    return hash;
}

static uint32_t index_hash(const audio_index_t *index)
{
    return hash_bytes(UINT32_C(2166136261), index, offsetof(audio_index_t, check));
}

static audio_index_t read_index(uint32_t offset)
{
    audio_index_t index;
    memcpy(&index, storage.index + offset, sizeof(index));
    const uint8_t *entries = storage.index + offset + OFFLINE_PAGE;
    if (index.magic != INDEX_MAGIC || !index.revision || index.count > storage.capacity / OFFLINE_SECTOR ||
        index.check != hash_bytes(index_hash(&index), entries, index.count * sizeof(uint16_t))) {
        return (audio_index_t){0};
    }
    return index;
}

static bool save_index(uint32_t count, uint32_t skip_start, uint32_t skip_count)
{
    audio_index_t index = { .magic = INDEX_MAGIC, .revision = revision + 1, .count = count };
    const uint32_t slot = (index.revision & 1u) * INDEX_SLOT_BYTES;
    uint8_t index_page[OFFLINE_PAGE];
    uint32_t hash = index_hash(&index);
    if (!storage.erase_index(slot)) return false;
    for (uint32_t i = 0; i < count;) {
        const uint32_t address = slot + OFFLINE_PAGE + i * sizeof(uint16_t);
        if (address % OFFLINE_SECTOR == 0 && !storage.erase_index(address)) return false;
        memset(index_page, 0xff, sizeof(index_page));
        size_t length = 0;
        while (i < count && length < sizeof(index_page)) {
            const uint16_t sector = sectors[i + (i >= skip_start ? skip_count : 0)];
            memcpy(index_page + length, &sector, sizeof(sector));
            length += sizeof(sector);
            ++i;
        }
        hash = hash_bytes(hash, index_page, length);
        if (!storage.program_index(address, index_page)) return false;
    }
    index.check = hash;
    memset(index_page, 0xff, sizeof(index_page));
    memcpy(index_page, &index, sizeof(index));
    if (!storage.program_index(slot, index_page)) return false;
    revision = index.revision;
    return true;
}

static uint32_t physical_offset(uint32_t offset)
{
    return (uint32_t)sectors[offset / OFFLINE_SECTOR] * OFFLINE_SECTOR + offset % OFFLINE_SECTOR;
}

static void read_audio_bytes(uint32_t offset, uint8_t *target, size_t length)
{
    while (length) {
        const size_t space = OFFLINE_SECTOR - offset % OFFLINE_SECTOR;
        const size_t count = length < space ? length : space;
        memcpy(target, storage.flash + physical_offset(offset), count);
        offset += count;
        target += count;
        length -= count;
    }
}

static audio_record_t record_at(uint32_t offset)
{
    audio_record_t record;
    memcpy(&record, storage.flash + physical_offset(offset), sizeof(record));
    return record;
}

void offline_audio_init(offline_flash_t flash)
{
    storage = flash;
    used = track = position = 0;
    track_index = track_count = 0;
    revision = 0;
    playing = false;
    reset_decoder(true);
    offline_audio_abort();
    if (!storage.index || storage.capacity / OFFLINE_SECTOR > MAX_SECTORS) {
        storage.capacity = 0;
        return;
    }
    const audio_index_t first = read_index(0);
    const audio_index_t second = read_index(INDEX_SLOT_BYTES);
    const audio_index_t index = second.revision > first.revision ? second : first;
    revision = index.revision;
    uint32_t limit = storage.capacity;
    if (revision) {
        limit = index.count * OFFLINE_SECTOR;
        const uint32_t slot = (revision & 1u) * INDEX_SLOT_BYTES;
        memcpy(sectors, storage.index + slot + OFFLINE_PAGE, index.count * sizeof(uint16_t));
        for (uint32_t i = 0; i < index.count; ++i) {
            if (sectors[i] >= storage.capacity / OFFLINE_SECTOR) {
                limit = 0;
                break;
            }
        }
    } else {
        for (uint32_t i = 0; i < limit / OFFLINE_SECTOR; ++i) sectors[i] = i;
    }
    while (used < limit) {
        const audio_record_t record = record_at(used);
        if (record.magic != RECORD_MAGIC || record.check != record_check(record) ||
            !valid_size(record.format, record.bytes) ||
            record.bytes > limit - used - OFFLINE_PAGE ||
            !valid_opus_header(record, storage.flash + physical_offset(used + OFFLINE_PAGE))) break;
        used += footprint(record.bytes);
        track_count++;
    }
}

uint32_t offline_audio_revision(void) { return revision; }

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
    if (record.format & OFFLINE_FORMAT_OPUS) return read32(storage.flash + physical_offset(offset + OFFLINE_PAGE + 4)) / 48u;
    const uint32_t frames = record.bytes / (2u * AUDIO_FORMAT_CHANNELS(record.format));
    return (uint32_t)((uint64_t)frames * 1000u / AUDIO_FORMAT_RATE(record.format));
}

uint32_t offline_audio_segment_format(uint32_t offset) { return record_at(offset).format; }

static uint32_t name_check(const audio_name_t *name)
{
    uint32_t check = UINT32_C(2166136261);
    for (size_t i = 0; i < name->length; ++i) {
        check = (check ^ name->bytes[i]) * UINT32_C(16777619);
    }
    return check;
}

size_t offline_audio_segment_name(uint32_t offset, uint8_t value[OFFLINE_NAME_BYTES])
{
    audio_name_t name;
    memcpy(&name, storage.flash + physical_offset(offset) + sizeof(audio_record_t), sizeof(name));
    if (!name.length || name.length > OFFLINE_NAME_BYTES || name.check != name_check(&name)) return 0;
    memcpy(value, name.bytes, name.length);
    return name.length;
}

stream_result_t offline_audio_delete(uint32_t offset, uint32_t expected_revision)
{
    if (total || playing || revision != expected_revision) return STREAM_CONFLICT;
    uint32_t start = 0;
    while (start < offset && start < used) {
        const uint32_t size = offline_audio_segment_size(start);
        if (!size) return STREAM_INVALID;
        start += size;
    }
    if (start != offset) return STREAM_INVALID;
    const uint32_t bytes = offline_audio_segment_size(offset);
    if (!bytes) return STREAM_INVALID;
    reset_decoder(true);
    if (!save_index((used - bytes) / OFFLINE_SECTOR, offset / OFFLINE_SECTOR, bytes / OFFLINE_SECTOR)) {
        return STREAM_INVALID;
    }
    memmove(sectors + offset / OFFLINE_SECTOR, sectors + (offset + bytes) / OFFLINE_SECTOR,
            ((used - offset - bytes) / OFFLINE_SECTOR) * sizeof(uint16_t));
    used -= bytes;
    track = position = 0;
    track_index = 0;
    track_count--;
    return STREAM_OK;
}

stream_result_t offline_audio_begin(uint32_t format, uint32_t bytes, bool replace,
                                    const uint8_t *name, size_t name_length)
{
    if (total || playing) return STREAM_CONFLICT;
    if (name_length > OFFLINE_NAME_BYTES || !valid_size(format, bytes) ||
        ((format & OFFLINE_FORMAT_OPUS) && !offline_opus_supported())) {
        return STREAM_INVALID;
    }
    const uint32_t available = storage.capacity - (replace ? 0 : used);
    if (available <= OFFLINE_PAGE || bytes > available - OFFLINE_PAGE) {
        return STREAM_FULL;
    }
    reset_decoder(true);
    if (replace) {
        if (!save_index(0, 0, 0)) return STREAM_INVALID;
        used = track = position = 0;
        track_index = track_count = 0;
    } else if (!revision && !save_index(used / OFFLINE_SECTOR, 0, 0)) {
        return STREAM_INVALID;
    }
    uint8_t occupied[(MAX_SECTORS + 7) / 8] = {0};
    uint32_t next = used / OFFLINE_SECTOR;
    for (uint32_t i = 0; i < next; ++i) occupied[sectors[i] / 8] |= 1u << (sectors[i] % 8);
    const uint32_t end = (used + footprint(bytes)) / OFFLINE_SECTOR;
    for (uint32_t i = 0; next < end && i < storage.capacity / OFFLINE_SECTOR; ++i) {
        if (!(occupied[i / 8] & (1u << (i % 8)))) sectors[next++] = i;
    }
    if (next != end) return STREAM_INVALID;
    total = bytes;
    write_format = format;
    write_name.length = name_length;
    if (name_length) {
        memcpy(write_name.bytes, name, name_length);
        write_name.check = name_check(&write_name);
    }
    erase_end = used;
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
            if (!storage.erase(physical_offset(erase_end))) {
                offline_audio_abort();
                return STREAM_INVALID;
            }
            erase_end += OFFLINE_SECTOR;
        }
        memcpy(page + in_page, data, count);
        received += count;
        if (count == space || received == total) {
            if (!storage.program(physical_offset(dest), page)) {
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
    if (!valid_opus_header(record, storage.flash + physical_offset(used + OFFLINE_PAGE))) {
        offline_audio_abort();
        return STREAM_INVALID;
    }
    record.check = record_check(record);
    const uint32_t end = used + footprint(total);
    memcpy(page, &record, sizeof(record));
    if (write_name.length) {
        memcpy(page + sizeof(record), &write_name, offsetof(audio_name_t, bytes) + write_name.length);
    }
    if (!storage.program(physical_offset(used), page) || !save_index(end / OFFLINE_SECTOR, 0, 0)) {
        offline_audio_abort();
        return STREAM_INVALID;
    }
    used = end;
    track_count++;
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

static uint32_t track_offset(uint32_t index)
{
    uint32_t offset = 0;
    for (uint32_t i = 0; i < index; i++) offset += footprint(record_at(offset).bytes);
    return offset;
}

bool offline_audio_track_info(uint32_t index, char name[OFFLINE_NAME_BYTES + 1], uint32_t *duration_ms)
{
    if (index >= track_count) return false;
    const uint32_t offset = track_offset(index);
    const size_t length = offline_audio_segment_name(offset, (uint8_t *)name);
    name[length] = '\0';
    *duration_ms = offline_audio_segment_ms(offset);
    return true;
}

bool offline_audio_select_track(uint32_t index)
{
    if (index >= track_count || total) return false;
    reset_decoder(true);
    track = track_offset(index);
    track_index = index;
    position = 0;
    playing = true;
    return true;
}

bool offline_audio_next_track(void)
{
    if (track_count < 2 || total) return false;
    reset_decoder(true);
    track += footprint(record_at(track).bytes);
    if (++track_index == track_count) track = track_index = 0;
    position = 0;
    return true;
}

static uint32_t opus_pcm_bytes(const uint8_t *header, uint32_t format)
{
    const uint32_t rate = AUDIO_FORMAT_RATE(format);
    const uint32_t frames = ((uint64_t)read32(header + 4) * rate + 47999u) / 48000u;
    return frames * 2u * AUDIO_FORMAT_CHANNELS(format);
}

offline_playback_status_t offline_audio_playback_status(void)
{
    if (!used) return (offline_playback_status_t){0};
    const audio_record_t record = record_at(track);
    offline_playback_status_t status = {
        .format = record.format,
        .played_bytes = position,
        .total_bytes = record.format & OFFLINE_FORMAT_OPUS ?
            opus_pcm_bytes(storage.flash + physical_offset(track + OFFLINE_PAGE),
                           record.format & ~OFFLINE_FORMAT_OPUS) : record.bytes,
        .index = track_index,
        .count = track_count,
        .playing = playing,
    };
    offline_audio_segment_name(track, (uint8_t *)status.name);
    return status;
}

static size_t render_opus(audio_record_t record, uint32_t format, uint32_t payload, uint8_t *output, size_t size,
                          uint32_t *end)
{
    const uint32_t channels = AUDIO_FORMAT_CHANNELS(format);
    const uint32_t rate = AUDIO_FORMAT_RATE(format);
    const uint32_t frame_bytes = 2u * channels;
    const uint32_t packet_bytes = OFFLINE_OPUS_PACKET(channels);
    const uint32_t pcm_bytes = rate / 50u * frame_bytes;
    const uint8_t *header = storage.flash + physical_offset(payload);
    const uint32_t skip = (read32(header) * rate / 48000u) * frame_bytes;
    *end = opus_pcm_bytes(header, format);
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
    if (!opus_playback.pending && offline_opus_ready() && next <= current + 1 &&
        next < (record.bytes - OFFLINE_OPUS_HEADER) / packet_bytes) {
        const unsigned write_slot = next & 1u;
        opus_playback.ready[write_slot] = UINT32_MAX;
        read_audio_bytes(payload + OFFLINE_OPUS_HEADER + next * packet_bytes, opus_packet, packet_bytes);
        offline_opus_decode(opus_packet, format, write_slot, restart);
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
        const uint32_t payload = track + OFFLINE_PAGE;
        uint32_t end = record.bytes;
        size_t count;
        if (record.format & OFFLINE_FORMAT_OPUS) {
            count = render_opus(record, format, payload, output, size, &end);
            if (!count && position != end) return;
        } else {
            const size_t remaining = end - position;
            count = remaining < size ? remaining : size;
            read_audio_bytes(payload + position, output, count);
        }
        position += count;
        output += count;
        size -= count;
        if (position == end) {
            track += footprint(record.bytes);
            track_index++;
            if (track == used) track = track_index = 0;
            position = 0;
            reset_decoder(false);
        }
    }
}
