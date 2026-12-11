#include "device_identity.h"
#include "name_storage.h"
#include "stream_core.h"

#include <string.h>

#include "hardware/flash.h"
#include "hardware/regs/addressmap.h"
#include "hardware/sync.h"
#include "pico/multicore.h"

#define NAME_STORAGE_ADDRESS (XIP_BASE + NAME_STORAGE_OFFSET)
#define LEGACY_RECORD_MAGIC UINT32_C(0x4d424e31)
#define SETTINGS_RECORD_MAGIC UINT32_C(0x4d424e32)

typedef struct {
    uint32_t magic;
    uint32_t revision;
    char suffix[DEVICE_SUFFIX_MAX + 1];
    uint32_t format;
    uint32_t checksum;
} name_record_t;

extern const uint8_t __flash_binary_end[];

bool device_name_available(void)
{
    return (uintptr_t)__flash_binary_end <= NAME_STORAGE_ADDRESS;
}

static uint32_t checksum(const name_record_t *record, size_t length)
{
    const uint8_t *bytes = (const uint8_t *)record;
    uint32_t hash = UINT32_C(2166136261);
    for (size_t i = 0; i < length; ++i) {
        hash = (hash ^ bytes[i]) * UINT32_C(16777619);
    }
    return hash;
}

static bool record_valid(const name_record_t *record)
{
    if (record->suffix[DEVICE_SUFFIX_MAX] != '\0') return false;
    const size_t length = strlen(record->suffix);
    if (length && !device_name_valid((const uint8_t *)record->suffix, length)) return false;
    if (record->magic == LEGACY_RECORD_MAGIC) {
        return length && record->format == checksum(record, offsetof(name_record_t, format));
    }
    return record->magic == SETTINGS_RECORD_MAGIC &&
        (stream_core_valid_format(record->format) || stream_core_valid_sample_rate(record->format)) &&
        record->checksum == checksum(record, offsetof(name_record_t, checksum));
}

static const name_record_t *current_record(void)
{
    const name_record_t *first = (const name_record_t *)NAME_STORAGE_ADDRESS;
    const name_record_t *second = (const name_record_t *)(NAME_STORAGE_ADDRESS + FLASH_SECTOR_SIZE);
    const bool first_valid = record_valid(first);
    const bool second_valid = record_valid(second);
    if (!first_valid) return second_valid ? second : NULL;
    return second_valid && second->revision > first->revision ? second : first;
}

bool device_name_load(char suffix[DEVICE_SUFFIX_MAX + 1])
{
    if (!device_name_available()) return false;
    const name_record_t *record = current_record();
    if (!record || !record->suffix[0]) return false;
    memcpy(suffix, record->suffix, sizeof(record->suffix));
    return true;
}

static uint32_t record_format(const name_record_t *record)
{
    if (!record || record->magic != SETTINGS_RECORD_MAGIC) return AUDIO_FORMAT(AUDIO_SAMPLE_RATE, 2);
    return stream_core_valid_sample_rate(record->format) ? AUDIO_FORMAT(record->format, 2) : record->format;
}

static bool store_record(const name_record_t *current, const void *suffix, size_t length, uint32_t format)
{
    const uint32_t offset = NAME_STORAGE_OFFSET +
        ((uintptr_t)current == NAME_STORAGE_ADDRESS ? FLASH_SECTOR_SIZE : 0);
    union {
        name_record_t record;
        uint8_t page[FLASH_PAGE_SIZE];
    } next = { .page = {0} };
    next.record.magic = SETTINGS_RECORD_MAGIC;
    next.record.revision = current ? current->revision + 1 : 1;
    memcpy(next.record.suffix, suffix, length);
    next.record.format = format;
    next.record.checksum = checksum(&next.record, offsetof(name_record_t, checksum));
    // Keep the previous record in the other sector until the new page is verified.
    multicore_lockout_start_blocking();
    const uint32_t irq = save_and_disable_interrupts();
    flash_range_erase(offset, FLASH_SECTOR_SIZE);
    flash_range_program(offset, next.page, sizeof(next.page));
    restore_interrupts(irq);
    multicore_lockout_end_blocking();
    const name_record_t *written = (const name_record_t *)(XIP_BASE + offset);
    return memcmp(written, next.page, sizeof(next.page)) == 0;
}

bool device_name_store(const uint8_t *value, size_t length)
{
    if (!device_name_available() || !device_name_valid(value, length)) return false;
    const name_record_t *current = current_record();
    if (current && strlen(current->suffix) == length && memcmp(current->suffix, value, length) == 0) {
        return true;
    }
    return store_record(current, value, length, record_format(current));
}

uint32_t pico_format_load(void)
{
    return record_format(device_name_available() ? current_record() : NULL);
}

bool pico_format_store(uint32_t format)
{
    if (!device_name_available() || !stream_core_valid_format(format)) return false;
    const name_record_t *current = current_record();
    if (record_format(current) == format) return true;
    const char *suffix = current ? current->suffix : "";
    return store_record(current, suffix, strlen(suffix), format);
}
