#pragma once

#include "esp_err.h"
#include <stdbool.h>
#include <stdint.h>

esp_err_t sticks3_board_init(void);
esp_err_t sticks3_lcd_power(void);
int sticks3_battery_percent(void);
bool sticks3_on_battery(void);
esp_err_t sticks3_power_off(void);
esp_err_t sticks3_imu_start(void);
bool sticks3_imu_read(int16_t xyz[3]);
esp_err_t sticks3_speaker_power(bool enable);
