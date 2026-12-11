#include "offline_audio.h"

#include <string.h>
#include "hardware/flash.h"
#include "hardware/regs/addressmap.h"
#include "hardware/sync.h"
#include "name_storage.h"
#include "pico/multicore.h"

#define AUDIO_STORAGE_OFFSET (256u * 1024u)
#define AUDIO_STORAGE_ADDRESS (XIP_BASE + AUDIO_STORAGE_OFFSET)
#define AUDIO_INDEX_OFFSET (AUDIO_STORAGE_OFFSET - OFFLINE_INDEX_BYTES)

extern const uint8_t __flash_binary_end[];

static bool erase_flash(uint32_t offset)
{
    multicore_lockout_start_blocking();
    const uint32_t irq = save_and_disable_interrupts();
    flash_range_erase(offset, OFFLINE_SECTOR);
    restore_interrupts(irq);
    multicore_lockout_end_blocking();
    return true;
}

static bool program_flash(uint32_t offset, const uint8_t page[OFFLINE_PAGE])
{
    multicore_lockout_start_blocking();
    const uint32_t irq = save_and_disable_interrupts();
    flash_range_program(offset, page, OFFLINE_PAGE);
    restore_interrupts(irq);
    multicore_lockout_end_blocking();
    return memcmp((const void *)(XIP_BASE + offset), page, OFFLINE_PAGE) == 0;
}

static bool erase_sector(uint32_t offset) { return erase_flash(AUDIO_STORAGE_OFFSET + offset); }
static bool erase_index(uint32_t offset) { return erase_flash(AUDIO_INDEX_OFFSET + offset); }
static bool program_page(uint32_t offset, const uint8_t page[OFFLINE_PAGE])
{
    return program_flash(AUDIO_STORAGE_OFFSET + offset, page);
}
static bool program_index(uint32_t offset, const uint8_t page[OFFLINE_PAGE])
{
    return program_flash(AUDIO_INDEX_OFFSET + offset, page);
}

offline_flash_t offline_board_flash(void)
{
    if ((uintptr_t)__flash_binary_end > XIP_BASE + AUDIO_INDEX_OFFSET || NAME_STORAGE_OFFSET <= AUDIO_STORAGE_OFFSET) {
        return (offline_flash_t){0};
    }
    return (offline_flash_t){ (const uint8_t *)AUDIO_STORAGE_ADDRESS,
                              NAME_STORAGE_OFFSET - AUDIO_STORAGE_OFFSET, erase_sector, program_page,
                              (const uint8_t *)(XIP_BASE + AUDIO_INDEX_OFFSET), erase_index, program_index };
}
