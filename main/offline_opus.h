#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define OFFLINE_OPUS_HEADER 8u
#define OFFLINE_OPUS_FRAME 960u
#define OFFLINE_OPUS_PACKET(channels) (80u * (channels))

bool offline_opus_init(void *workspace, size_t size);
bool offline_opus_supported(void);
size_t offline_opus_stream_reserve(void);
bool offline_opus_ready(void);
void offline_opus_decode(const uint8_t *packet, uint32_t format, unsigned slot, bool reset);
const uint8_t *offline_opus_samples(unsigned slot);
void offline_opus_wait(void);
