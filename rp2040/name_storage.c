#include "device_identity.h"

#include <string.h>

#include "hardware/flash.h"
#include "hardware/regs/addressmap.h"
#include "hardware/sync.h"

#define NAME_STORAGE_OFFSET (PICO_FLASH_SIZE_BYTES - 2 * FLASH_SECTOR_SIZE)
#define NAME_STORAGE_ADDRESS (XIP_BASE + NAME_STORAGE_OFFSET)
#define NAME_RECORD_MAGIC UINT32_C(0x4d424e31)

typedef struct {
    uint32_t magic;
    uint32_t revision;
    char suffix[DEVICE_SUFFIX_MAX + 1];
    uint32_t checksum;
} name_record_t;

extern const uint8_t __flash_binary_end[];

bool device_name_available(void)
{
    return (uintptr_t)__flash_binary_end <= NAME_STORAGE_ADDRESS;
}

static uint32_t checksum(const name_record_t *record)
{
    const uint8_t *bytes = (const uint8_t *)record;
    uint32_t hash = UINT32_C(2166136261);
    for (size_t i = 0; i < offsetof(name_record_t, checksum); ++i) {
        hash = (hash ^ bytes[i]) * UINT32_C(16777619);
    }
    return hash;
}

static bool record_valid(const name_record_t *record)
{
    return record->magic == NAME_RECORD_MAGIC && record->suffix[DEVICE_SUFFIX_MAX] == '\0' &&
        record->checksum == checksum(record) &&
        device_name_valid((const uint8_t *)record->suffix, strlen(record->suffix));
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
    if (!record) return false;
    memcpy(suffix, record->suffix, sizeof(record->suffix));
    return true;
}

bool device_name_store(const uint8_t *value, size_t length)
{
    if (!device_name_available() || !device_name_valid(value, length)) return false;
    const name_record_t *current = current_record();
    if (current && strlen(current->suffix) == length && memcmp(current->suffix, value, length) == 0) {
        return true;
    }
    const uint32_t offset = NAME_STORAGE_OFFSET +
        ((uintptr_t)current == NAME_STORAGE_ADDRESS ? FLASH_SECTOR_SIZE : 0);
    union {
        name_record_t record;
        uint8_t page[FLASH_PAGE_SIZE];
    } next = { .page = {0} };
    next.record.magic = NAME_RECORD_MAGIC;
    next.record.revision = current ? current->revision + 1 : 1;
    memcpy(next.record.suffix, value, length);
    next.record.checksum = checksum(&next.record);
    // Keep the previous record in the other sector until the new page is verified.
    const uint32_t irq = save_and_disable_interrupts();
    flash_range_erase(offset, FLASH_SECTOR_SIZE);
    flash_range_program(offset, next.page, sizeof(next.page));
    restore_interrupts(irq);
    const name_record_t *written = (const name_record_t *)(XIP_BASE + offset);
    return memcmp(written, next.page, sizeof(next.page)) == 0;
}
