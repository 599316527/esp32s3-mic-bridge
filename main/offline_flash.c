#include "offline_audio.h"

#include <string.h>
#include "esp_partition.h"

static const esp_partition_t *partition;
static const esp_partition_t *index_partition;
static const uint8_t *mapped;
static const uint8_t *mapped_index;

static bool erase_sector(uint32_t offset)
{
    return esp_partition_erase_range(partition, offset, OFFLINE_SECTOR) == ESP_OK;
}

static bool program_page(uint32_t offset, const uint8_t page[OFFLINE_PAGE])
{
    return esp_partition_write(partition, offset, page, OFFLINE_PAGE) == ESP_OK &&
        memcmp(mapped + offset, page, OFFLINE_PAGE) == 0;
}

static bool erase_index(uint32_t offset)
{
    return esp_partition_erase_range(index_partition, offset, OFFLINE_SECTOR) == ESP_OK;
}

static bool program_index(uint32_t offset, const uint8_t page[OFFLINE_PAGE])
{
    return esp_partition_write(index_partition, offset, page, OFFLINE_PAGE) == ESP_OK &&
        memcmp(mapped_index + offset, page, OFFLINE_PAGE) == 0;
}

offline_flash_t offline_board_flash(void)
{
    partition = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "audio");
    index_partition = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x41, "audio_idx");
    esp_partition_mmap_handle_t handle, index_handle;
    const void *address, *index_address;
    if (!partition || !index_partition || index_partition->size < OFFLINE_INDEX_BYTES ||
        esp_partition_mmap(partition, 0, partition->size, ESP_PARTITION_MMAP_DATA, &address, &handle) != ESP_OK) {
        return (offline_flash_t){0};
    }
    if (esp_partition_mmap(index_partition, 0, OFFLINE_INDEX_BYTES, ESP_PARTITION_MMAP_DATA, &index_address,
                           &index_handle) != ESP_OK) {
        esp_partition_munmap(handle);
        return (offline_flash_t){0};
    }
    mapped = address;
    mapped_index = index_address;
    return (offline_flash_t){ mapped, partition->size, erase_sector, program_page,
                              mapped_index, erase_index, program_index };
}
