#include "sticks3_board.h"

#include <string.h>
#include "driver/i2c_master.h"
#include "esp_check.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static const char *TAG = "sticks3-board";
static i2c_master_dev_handle_t pmic;
static i2c_master_dev_handle_t imu;
static i2c_master_dev_handle_t codec;
extern const uint8_t bmi270_config[] asm("_binary_bmi270_config_bin_start");

static esp_err_t read_regs(i2c_master_dev_handle_t device, uint8_t reg, uint8_t *value, size_t size)
{
    return i2c_master_transmit_receive(device, &reg, 1, value, size, 100);
}

static esp_err_t write_reg(i2c_master_dev_handle_t device, uint8_t reg, uint8_t value)
{
    const uint8_t data[] = {reg, value};
    return i2c_master_transmit(device, data, sizeof(data), 100);
}

static esp_err_t pmic_bits(uint8_t reg, uint8_t mask, uint8_t value)
{
    uint8_t before;
    ESP_RETURN_ON_ERROR(read_regs(pmic, reg, &before, 1), TAG, "PM1 read");
    return write_reg(pmic, reg, (before & ~mask) | value);
}

static esp_err_t configure_pmic_output(unsigned pin, bool enabled)
{
    const uint8_t mask = 1u << pin;
    ESP_RETURN_ON_ERROR(pmic_bits(0x16, 3u << (pin * 2), 0), TAG, "PM1 pin function");
    ESP_RETURN_ON_ERROR(pmic_bits(0x13, mask, 0), TAG, "PM1 push-pull");
    ESP_RETURN_ON_ERROR(pmic_bits(0x11, mask, enabled ? mask : 0), TAG, "PM1 output");
    return pmic_bits(0x10, mask, mask);
}

esp_err_t sticks3_board_init(void)
{
    const i2c_master_bus_config_t config = {
        .i2c_port = I2C_NUM_1, .scl_io_num = GPIO_NUM_48, .sda_io_num = GPIO_NUM_47,
        .clk_source = I2C_CLK_SRC_DEFAULT, .glitch_ignore_cnt = 7,
    };
    i2c_master_bus_handle_t bus;
    ESP_RETURN_ON_ERROR(i2c_new_master_bus(&config, &bus), TAG, "internal I2C");
    i2c_device_config_t settings = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7, .device_address = 0x6e, .scl_speed_hz = 100000,
    };
    ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(bus, &settings, &pmic), TAG, "PM1 device");
    settings.device_address = 0x68;
    ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(bus, &settings, &imu), TAG, "BMI270 device");
    settings.device_address = 0x18;
    return i2c_master_bus_add_device(bus, &settings, &codec);
}

esp_err_t sticks3_lcd_power(void) { return configure_pmic_output(2, true); }

esp_err_t sticks3_imu_start(void)
{
    uint8_t chip;
    ESP_RETURN_ON_ERROR(read_regs(imu, 0x00, &chip, 1), TAG, "BMI270 chip ID");
    ESP_RETURN_ON_FALSE(chip == 0x24, ESP_ERR_NOT_FOUND, TAG, "unexpected IMU: 0x%02x", chip);
    ESP_RETURN_ON_ERROR(write_reg(imu, 0x7e, 0xb6), TAG, "BMI270 reset");
    vTaskDelay(pdMS_TO_TICKS(3));
    ESP_RETURN_ON_ERROR(write_reg(imu, 0x7c, 0x00), TAG, "BMI270 power configuration");
    esp_rom_delay_us(500);
    ESP_RETURN_ON_ERROR(write_reg(imu, 0x59, 0x00), TAG, "BMI270 init control");
    enum { CONFIG_CHUNK = 128, CONFIG_BYTES = 8192 };
    uint8_t data[CONFIG_CHUNK + 1] = {0x5e};
    for (unsigned offset = 0; offset < CONFIG_BYTES; offset += CONFIG_CHUNK) {
        const uint8_t address[] = {0x5b, (offset / 2) & 0x0f, (offset / 2) >> 4};
        ESP_RETURN_ON_ERROR(i2c_master_transmit(imu, address, sizeof(address), 100), TAG, "BMI270 config address");
        memcpy(data + 1, bmi270_config + offset, CONFIG_CHUNK);
        ESP_RETURN_ON_ERROR(i2c_master_transmit(imu, data, sizeof(data), 100), TAG, "BMI270 config data");
    }
    ESP_RETURN_ON_ERROR(write_reg(imu, 0x59, 0x01), TAG, "BMI270 init");
    vTaskDelay(pdMS_TO_TICKS(150));
    ESP_RETURN_ON_ERROR(read_regs(imu, 0x21, &chip, 1), TAG, "BMI270 status");
    ESP_RETURN_ON_FALSE((chip & 0x0f) == 1, ESP_FAIL, TAG, "BMI270 init status: 0x%02x", chip);
    ESP_RETURN_ON_ERROR(write_reg(imu, 0x40, 0xa7), TAG, "BMI270 50 Hz accelerometer");
    ESP_RETURN_ON_ERROR(write_reg(imu, 0x41, 0x00), TAG, "BMI270 +/-2g");
    return write_reg(imu, 0x7d, 0x04);
}

bool sticks3_imu_read(int16_t xyz[3])
{
    uint8_t data[6];
    if (read_regs(imu, 0x0c, data, sizeof(data)) != ESP_OK) return false;
    for (unsigned i = 0; i < 3; i++) xyz[i] = (int16_t)(data[2 * i] | ((uint16_t)data[2 * i + 1] << 8));
    return true;
}

esp_err_t sticks3_speaker_power(bool enable)
{
    if (!enable) return configure_pmic_output(3, false);
    ESP_RETURN_ON_ERROR(configure_pmic_output(3, false), TAG, "speaker amp off");
    const uint8_t registers[][2] = {
        {0x00, 0x80}, {0x01, 0xb5}, {0x02, 0x18}, {0x09, 0x0c},
        {0x0d, 0x01}, {0x12, 0x00}, {0x13, 0x10}, {0x32, 0xbf}, {0x37, 0x08},
    };
    for (unsigned i = 0; i < sizeof(registers) / sizeof(registers[0]); i++) {
        ESP_RETURN_ON_ERROR(i2c_master_transmit(codec, registers[i], sizeof(registers[i]), 100), TAG, "ES8311 setup");
    }
    return pmic_bits(0x11, 1u << 3, 1u << 3);
}
