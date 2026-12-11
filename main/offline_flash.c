#include "offline_audio.h"

#include <string.h>
#include "esp_partition.h"

static const esp_partition_t *partition;
static const uint8_t *mapped;

static bool erase_sector(uint32_t offset)
{
    return esp_partition_erase_range(partition, offset, OFFLINE_SECTOR) == ESP_OK;
}

static bool program_page(uint32_t offset, const uint8_t page[OFFLINE_PAGE])
{
    return esp_partition_write(partition, offset, page, OFFLINE_PAGE) == ESP_OK &&
        memcmp(mapped + offset, page, OFFLINE_PAGE) == 0;
}

offline_flash_t offline_board_flash(void)
{
    partition = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "audio");
    esp_partition_mmap_handle_t handle;
    const void *address;
    if (!partition || esp_partition_mmap(partition, 0, partition->size, ESP_PARTITION_MMAP_DATA,
                                         &address, &handle) != ESP_OK) return (offline_flash_t){0};
    mapped = address;
    return (offline_flash_t){ mapped, partition->size, erase_sector, program_page };
}
