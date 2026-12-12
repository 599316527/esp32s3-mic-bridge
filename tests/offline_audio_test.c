#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "offline_audio.h"
#include "offline_opus.h"

static uint8_t flash[OFFLINE_SECTOR * 3];
static uint8_t index_flash[OFFLINE_INDEX_BYTES];
static bool reject_index_header;
static uint8_t decoded[2][OFFLINE_OPUS_FRAME * 4];

bool offline_opus_supported(void) { return true; }
bool offline_opus_ready(void) { return true; }
void offline_opus_wait(void) {}
const uint8_t *offline_opus_samples(unsigned slot) { return decoded[slot]; }

void offline_opus_decode(const uint8_t *packet, uint32_t format, unsigned slot, bool reset)
{
    const size_t frame_bytes = AUDIO_FORMAT_RATE(format) / 50u * AUDIO_FORMAT_CHANNELS(format) * 2u;
    assert(reset == (packet[0] == 7));
    memset(decoded[slot], packet[0], frame_bytes);
}

static bool erase(uint32_t offset)
{
    assert(offset % OFFLINE_SECTOR == 0 && offset < sizeof(flash));
    memset(flash + offset, 0xff, OFFLINE_SECTOR);
    return true;
}

static bool program(uint32_t offset, const uint8_t page[OFFLINE_PAGE])
{
    assert(offset % OFFLINE_PAGE == 0 && offset < sizeof(flash));
    for (size_t i = 0; i < OFFLINE_PAGE; ++i) {
        assert((flash[offset + i] & page[i]) == page[i]);
        flash[offset + i] &= page[i];
    }
    return true;
}

static bool erase_index(uint32_t offset)
{
    assert(offset % OFFLINE_SECTOR == 0 && offset < sizeof(index_flash));
    memset(index_flash + offset, 0xff, OFFLINE_SECTOR);
    return true;
}

static bool program_index(uint32_t offset, const uint8_t page[OFFLINE_PAGE])
{
    assert(offset % OFFLINE_PAGE == 0 && offset < sizeof(index_flash));
    if (reject_index_header && offset % (OFFLINE_INDEX_BYTES / 2) == 0) return false;
    for (size_t i = 0; i < OFFLINE_PAGE; ++i) {
        assert((index_flash[offset + i] & page[i]) == page[i]);
        index_flash[offset + i] &= page[i];
    }
    return true;
}

static void reopen(void)
{
    offline_audio_init((offline_flash_t){ flash, sizeof(flash), erase, program, index_flash, erase_index, program_index });
}

static void write_samples(uint32_t format, const uint8_t *bytes, size_t size)
{
    assert(offline_audio_begin(format, size, false, NULL, 0) == STREAM_OK);
    assert(offline_audio_append(0, bytes, 1) == STREAM_OK);
    assert(offline_audio_append(1, bytes + 1, size - 1) == STREAM_OK);
    assert(offline_audio_finish() == STREAM_OK);
}

int main(void)
{
    const uint32_t mono = AUDIO_FORMAT(16000, 1);
    const uint32_t stereo = AUDIO_FORMAT(48000, 2);
    const uint8_t first[] = {1, 2, 3, 4};
    const uint8_t second[] = {5, 6, 7, 8};
    uint8_t packet[4];
    memset(flash, 0xff, sizeof(flash));
    memset(index_flash, 0xff, sizeof(index_flash));
    reopen();
    assert(!offline_audio_toggle());
    assert(!offline_audio_is_playing());
    assert(offline_audio_begin(stereo, 2, false, NULL, 0) == STREAM_INVALID);
    write_samples(mono, first, sizeof(first));
    memset(index_flash, 0xff, sizeof(index_flash));
    reopen();
    assert(offline_audio_status().used == OFFLINE_SECTOR);
    assert(offline_audio_begin(stereo, sizeof(second), false, NULL, 0) == STREAM_OK);
    assert(offline_audio_append(0, second, sizeof(second)) == STREAM_OK);
    reopen();
    assert(offline_audio_status().used == OFFLINE_SECTOR);
    assert(offline_audio_status().total == 0);
    write_samples(stereo, second, sizeof(second));
    assert(offline_audio_status().used == 2 * OFFLINE_SECTOR);
    offline_playback_status_t playback_status = offline_audio_playback_status();
    assert(playback_status.count == 2 && playback_status.index == 0 && playback_status.total_bytes == sizeof(first));
    assert(offline_audio_begin(stereo, OFFLINE_SECTOR, false, NULL, 0) == STREAM_FULL);
    assert(offline_audio_format() == mono);
    memset(packet, 0xff, sizeof(packet));
    offline_audio_render(mono, packet, sizeof(packet));
    assert(!memcmp(packet, (uint8_t[4]){0}, sizeof(packet)));
    assert(offline_audio_toggle());
    assert(offline_audio_is_playing());
    offline_audio_render(mono, packet, 2);
    assert(!memcmp(first, packet, 2));
    assert(!offline_audio_toggle());
    assert(!offline_audio_is_playing());
    playback_status = offline_audio_playback_status();
    assert(!playback_status.playing && playback_status.played_bytes == 2);
    offline_audio_render(mono, packet, 2);
    assert(!memcmp(packet, (uint8_t[2]){0}, 2));
    assert(offline_audio_toggle());
    offline_audio_render(mono, packet, 2);
    assert(!memcmp(first + 2, packet, 2));
    assert(offline_audio_format() == stereo);
    playback_status = offline_audio_playback_status();
    assert(playback_status.index == 1 && playback_status.played_bytes == 0 && playback_status.format == stereo);
    char track_name[OFFLINE_NAME_BYTES + 1];
    uint32_t track_duration;
    assert(offline_audio_track_info(1, track_name, &track_duration));
    assert(!offline_audio_track_info(2, track_name, &track_duration));
    assert(!offline_audio_select_track(2));
    assert(offline_audio_next_track() && offline_audio_playback_status().index == 0);
    offline_audio_pause();
    assert(offline_audio_select_track(1) && offline_audio_is_playing());
    offline_audio_render(mono, packet, sizeof(packet));
    assert(!memcmp(packet, (uint8_t[4]){0}, sizeof(packet)));
    offline_audio_render(stereo, packet, sizeof(packet));
    assert(!memcmp(second, packet, sizeof(packet)));
    assert(offline_audio_format() == mono);
    offline_audio_render(mono, packet, sizeof(packet));
    assert(!memcmp(first, packet, sizeof(packet)));
    reopen();
    assert(offline_audio_status().used == 2 * OFFLINE_SECTOR);
    assert(offline_audio_format() == mono);
    assert(!offline_audio_is_playing());
    write_samples(stereo, second, sizeof(second));
    assert(offline_audio_segment_size(OFFLINE_SECTOR) == OFFLINE_SECTOR);
    assert(offline_audio_status().used == sizeof(flash));
    assert(offline_audio_begin(mono, sizeof(first), false, NULL, 0) == STREAM_FULL);
    assert(offline_audio_begin(stereo, 2, true, NULL, 0) == STREAM_INVALID);
    assert(offline_audio_status().used == sizeof(flash));
    const uint8_t name[] = "环境录音.wav";
    assert(offline_audio_begin(stereo, sizeof(second), true, name, OFFLINE_NAME_BYTES + 1) == STREAM_INVALID);
    assert(offline_audio_begin(stereo, sizeof(second), true, name, sizeof(name) - 1) == STREAM_OK);
    assert(offline_audio_status().used == 0);
    assert(offline_audio_append(0, second, sizeof(second)) == STREAM_OK);
    assert(offline_audio_finish() == STREAM_OK);
    reopen();
    assert(offline_audio_segment_size(0) == OFFLINE_SECTOR);
    uint8_t stored_name[OFFLINE_NAME_BYTES];
    assert(offline_audio_segment_name(0, stored_name) == sizeof(name) - 1);
    assert(!memcmp(stored_name, name, sizeof(name) - 1));
    playback_status = offline_audio_playback_status();
    assert(playback_status.count == 1 && !strcmp(playback_status.name, (const char *)name));
    uint8_t *name_checksum = flash + 4 * sizeof(uint32_t);
    *name_checksum ^= 1;
    reopen();
    assert(offline_audio_segment_name(0, stored_name) == 0);
    assert(offline_audio_segment_size(OFFLINE_SECTOR) == 0);
    assert(offline_audio_status().used == OFFLINE_SECTOR);
    assert(offline_audio_toggle());
    offline_audio_render(stereo, packet, sizeof(packet));
    assert(!memcmp(second, packet, sizeof(packet)));
    offline_audio_render(stereo, packet, sizeof(packet));
    assert(!memcmp(second, packet, sizeof(packet)));
    offline_audio_pause();
    assert(offline_audio_begin(mono, sizeof(first), true, NULL, 0) == STREAM_OK);
    reopen();
    assert(offline_audio_status().used == 0);

    uint8_t opus[OFFLINE_OPUS_HEADER + 2 * OFFLINE_OPUS_PACKET(2)] = {0x38, 1, 0, 0, 0xb0, 4};
    opus[OFFLINE_OPUS_HEADER] = 7;
    opus[OFFLINE_OPUS_HEADER + OFFLINE_OPUS_PACKET(2)] = 9;
    assert(offline_audio_begin(stereo | OFFLINE_FORMAT_OPUS, sizeof(opus) - 1, false, NULL, 0) == STREAM_INVALID);
    write_samples(stereo | OFFLINE_FORMAT_OPUS, opus, sizeof(opus));
    write_samples(mono, first, sizeof(first));
    reopen();
    assert(offline_audio_segment_ms(0) == 25);
    playback_status = offline_audio_playback_status();
    assert(playback_status.format == (stereo | OFFLINE_FORMAT_OPUS) && playback_status.total_bytes == 1200 * 4);
    assert(offline_audio_segment_name(0, stored_name) == 0);
    assert(offline_audio_format() == stereo);
    assert(offline_audio_toggle());
    offline_audio_render(stereo, packet, sizeof(packet));
    assert(!memcmp(packet, (uint8_t[4]){0}, sizeof(packet)));
    uint8_t playback[1200 * 4];
    offline_audio_render(stereo, playback, (960 - 312) * 4);
    assert(offline_audio_toggle() == false);
    assert(offline_audio_toggle());
    offline_audio_render(stereo, playback + (960 - 312) * 4, (1200 - 960 + 312) * 4);
    for (size_t i = 0; i < sizeof(playback); ++i) {
        assert(playback[i] == (i < (960 - 312) * 4 ? 7 : 9));
    }
    assert(offline_audio_format() == mono);
    offline_audio_render(mono, packet, sizeof(packet));
    assert(!memcmp(first, packet, sizeof(packet)));
    assert(offline_audio_format() == stereo);
    memset(flash, 0xff, sizeof(flash));
    memset(index_flash, 0xff, sizeof(index_flash));
    reopen();
    write_samples(mono, first, sizeof(first));
    write_samples(stereo, second, sizeof(second));
    write_samples(mono, first, sizeof(first));
    const uint32_t previous_revision = offline_audio_revision();
    reject_index_header = true;
    assert(offline_audio_delete(0, previous_revision) == STREAM_INVALID);
    reopen();
    assert(offline_audio_status().used == sizeof(flash));
    assert(offline_audio_revision() == previous_revision);
    reject_index_header = false;
    assert(offline_audio_delete(2 * OFFLINE_SECTOR, previous_revision) == STREAM_OK);
    assert(offline_audio_delete(0, previous_revision) == STREAM_CONFLICT);
    assert(offline_audio_delete(0, offline_audio_revision()) == STREAM_OK);
    reopen();
    assert(offline_audio_status().used == OFFLINE_SECTOR);
    assert(offline_audio_segment_format(0) == stereo);
    playback_status = offline_audio_playback_status();
    assert(playback_status.count == 1 && playback_status.index == 0 && playback_status.format == stereo);

    uint8_t source[OFFLINE_SECTOR], copied[OFFLINE_SECTOR];
    for (size_t i = 0; i < sizeof(source); ++i) source[i] = (uint8_t)(i / 11);
    write_samples(mono, source, sizeof(source));
    reopen();
    assert(offline_audio_status().used == sizeof(flash));
    assert(offline_audio_toggle());
    offline_audio_render(stereo, packet, sizeof(packet));
    assert(!memcmp(second, packet, sizeof(packet)));
    offline_audio_render(mono, copied, sizeof(copied));
    assert(!memcmp(source, copied, sizeof(source)));
    offline_audio_pause();
    assert(offline_audio_delete(OFFLINE_SECTOR, offline_audio_revision()) == STREAM_OK);
    assert(offline_audio_delete(0, offline_audio_revision()) == STREAM_OK);
    reopen();
    assert(offline_audio_status().used == 0);
    assert(!offline_audio_toggle());
    write_samples(mono, first, sizeof(first));
    reopen();
    assert(offline_audio_status().used == OFFLINE_SECTOR);
    puts("offline_audio: persistence, recovery, formats, Opus, names, deletion, and reclaimed sectors passed");
}
