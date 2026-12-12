#pragma once

#include "stream_core.h"

#define OFFLINE_SECTOR 4096u
#define OFFLINE_PAGE 256u
#define OFFLINE_STATUS_SIZE 20u
#define OFFLINE_SEGMENTS_SIZE 128u
#define OFFLINE_NAME_BYTES 64u
#define OFFLINE_BEGIN_BYTES 9u
#define OFFLINE_INDEX_BYTES (4u * OFFLINE_SECTOR)
#define OFFLINE_USB_SESSION UINT32_MAX
#define OFFLINE_FORMAT_OPUS UINT32_C(0x80000000)

enum { OFFLINE_BEGIN = 1, OFFLINE_FINISH = 2, OFFLINE_ABORT = 3, OFFLINE_DATA = 4, OFFLINE_REPLACE = 5, OFFLINE_DELETE = 6 };

typedef struct {
    const uint8_t *flash;
    uint32_t capacity;
    bool (*erase)(uint32_t offset);
    bool (*program)(uint32_t offset, const uint8_t page[OFFLINE_PAGE]);
    const uint8_t *index;
    bool (*erase_index)(uint32_t offset);
    bool (*program_index)(uint32_t offset, const uint8_t page[OFFLINE_PAGE]);
} offline_flash_t;

typedef struct {
    uint32_t capacity;
    uint32_t used;
    uint32_t received;
    uint32_t total;
} offline_status_t;

typedef struct {
    uint32_t format;
    uint32_t played_bytes;
    uint32_t total_bytes;
    uint32_t index;
    uint32_t count;
    bool playing;
    char name[OFFLINE_NAME_BYTES + 1];
} offline_playback_status_t;

offline_flash_t offline_board_flash(void);
void offline_audio_init(offline_flash_t flash);
offline_status_t offline_audio_status(void);
offline_playback_status_t offline_audio_playback_status(void);
bool offline_audio_track_info(uint32_t index, char name[OFFLINE_NAME_BYTES + 1], uint32_t *duration_ms);
bool offline_audio_select_track(uint32_t index);
bool offline_audio_next_track(void);
uint32_t offline_audio_revision(void);
uint32_t offline_audio_segment_size(uint32_t offset);
uint32_t offline_audio_segment_ms(uint32_t offset);
uint32_t offline_audio_segment_format(uint32_t offset);
size_t offline_audio_segment_name(uint32_t offset, uint8_t name[OFFLINE_NAME_BYTES]);
stream_result_t offline_audio_delete(uint32_t offset, uint32_t expected_revision);
stream_result_t offline_audio_begin(uint32_t format, uint32_t bytes, bool replace,
                                    const uint8_t *name, size_t name_length);
stream_result_t offline_audio_append(uint32_t offset, const uint8_t *data, size_t size);
stream_result_t offline_audio_finish(void);
void offline_audio_abort(void);
bool offline_audio_toggle(void);
void offline_audio_pause(void);
bool offline_audio_is_playing(void);
uint32_t offline_audio_format(void);
void offline_audio_render(uint32_t format, uint8_t *output, size_t size);
