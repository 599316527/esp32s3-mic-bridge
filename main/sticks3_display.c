#include "sticks3_display.h"
#include "device_identity.h"
#include "sticks3_board.h"
#include "sticks3_controls.h"
#include "sticks3_screen.h"
#include "sticks3_speaker.h"

#include <stdatomic.h>
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_app_desc.h"
#include "esp_check.h"
#include "esp_flash.h"
#include "esp_heap_caps.h"
#include "esp_lcd_io_spi.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_psram.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs.h"

enum { PANEL_WIDTH = STICKS3_HEIGHT, PANEL_HEIGHT = STICKS3_WIDTH,
       PANEL_STRIP_ROWS = 20, BACKLIGHT_GPIO = GPIO_NUM_38, PANEL_STRIP_PIXELS = PANEL_WIDTH * PANEL_STRIP_ROWS };
static const char *TAG = "sticks3-display";
static const char *const screen_timeout_key = "screen_timeout";
static const char *const shutdown_timeout_key = "shutdown_time";
static const char *const shake_key = "speaker_shake";
extern const uint8_t sticks3_font[] asm("_binary_sticks3_font_bin_start");

static TaskHandle_t display;
static sticks3_buttons_t buttons;
static atomic_bool screen_off;

static uint8_t load_setting(nvs_handle_t settings, const char *key, unsigned count)
{
    uint8_t value;
    const esp_err_t result = nvs_get_u8(settings, key, &value);
    if (result == ESP_OK) return value < count ? value : 0;
    if (result != ESP_ERR_NVS_NOT_FOUND) ESP_ERROR_CHECK_WITHOUT_ABORT(result);
    return 0;
}

static void save_setting(nvs_handle_t settings, const char *key, uint8_t value)
{
    esp_err_t result = nvs_set_u8(settings, key, value);
    if (result == ESP_OK) result = nvs_commit(settings);
    ESP_ERROR_CHECK_WITHOUT_ABORT(result);
}

void sticks3_display_poll_buttons(uint32_t now_ms)
{
    const unsigned events = sticks3_buttons_update(&buttons, gpio_get_level(GPIO_NUM_11) == 0,
                                                   gpio_get_level(GPIO_NUM_12) == 0,
                                                   atomic_load(&screen_off), now_ms);
    if (events) xTaskNotify(display, events, eSetBits);
}

static bool color_transfer_done(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *event, void *context)
{
    (void)io;
    (void)event;
    BaseType_t wake = pdFALSE;
    xSemaphoreGiveFromISR(context, &wake);
    return wake == pdTRUE;
}

static esp_err_t init_panel(esp_lcd_panel_handle_t *panel, SemaphoreHandle_t transfer_done)
{
    ESP_RETURN_ON_ERROR(gpio_set_direction(BACKLIGHT_GPIO, GPIO_MODE_OUTPUT), TAG, "backlight GPIO");
    ESP_RETURN_ON_ERROR(gpio_set_level(BACKLIGHT_GPIO, 0), TAG, "backlight off");
    ESP_RETURN_ON_ERROR(sticks3_lcd_power(), TAG, "LCD power");
    vTaskDelay(pdMS_TO_TICKS(20));
    const spi_bus_config_t spi = {
        .mosi_io_num = GPIO_NUM_39, .miso_io_num = -1, .sclk_io_num = GPIO_NUM_40,
        .quadwp_io_num = -1, .quadhd_io_num = -1, .max_transfer_sz = PANEL_STRIP_PIXELS * sizeof(uint16_t),
    };
    ESP_RETURN_ON_ERROR(spi_bus_initialize(SPI3_HOST, &spi, SPI_DMA_CH_AUTO), TAG, "LCD SPI");
    const esp_lcd_panel_io_spi_config_t io_config = {
        .dc_gpio_num = GPIO_NUM_45, .cs_gpio_num = GPIO_NUM_41, .pclk_hz = 40000000,
        .lcd_cmd_bits = 8, .lcd_param_bits = 8, .trans_queue_depth = 1,
        .on_color_trans_done = color_transfer_done, .user_ctx = transfer_done,
    };
    esp_lcd_panel_io_handle_t io;
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)SPI3_HOST, &io_config, &io), TAG, "LCD IO");
    const esp_lcd_panel_dev_config_t panel_config = {
        .reset_gpio_num = GPIO_NUM_21, .bits_per_pixel = 16, .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
    };
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_st7789(io, &panel_config, panel), TAG, "ST7789");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_reset(*panel), TAG, "LCD reset");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_init(*panel), TAG, "LCD init");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_invert_color(*panel, true), TAG, "LCD inversion");
    return esp_lcd_panel_set_gap(*panel, 52, 40);
}

static void flush_frame(esp_lcd_panel_handle_t panel, SemaphoreHandle_t transfer_done,
                        const uint16_t *pixels, uint16_t *dma, bool primary_left)
{
    for (unsigned top = 0; top < PANEL_HEIGHT; top += PANEL_STRIP_ROWS) {
        for (unsigned x = 0; x < PANEL_WIDTH; x++) {
            const uint16_t *landscape = primary_left ?
                pixels + x * STICKS3_WIDTH + STICKS3_WIDTH - 1 - top :
                pixels + (PANEL_WIDTH - 1 - x) * STICKS3_WIDTH + top;
            for (unsigned row = 0; row < PANEL_STRIP_ROWS; row++) {
                const int offset = primary_left ? -(int)row : (int)row;
                dma[row * PANEL_WIDTH + x] = __builtin_bswap16(landscape[offset]);
            }
        }
        ESP_ERROR_CHECK(esp_lcd_panel_draw_bitmap(panel, 0, top, PANEL_WIDTH, top + PANEL_STRIP_ROWS, dma));
        xSemaphoreTake(transfer_done, portMAX_DELAY);
    }
}

static void display_task(void *arg)
{
    (void)arg;
    ESP_ERROR_CHECK(sticks3_board_init());
    SemaphoreHandle_t done = xSemaphoreCreateBinary();
    esp_lcd_panel_handle_t panel;
    ESP_ERROR_CHECK(done ? init_panel(&panel, done) : ESP_ERR_NO_MEM);
    uint16_t *pixels = heap_caps_malloc(STICKS3_WIDTH * STICKS3_HEIGHT * sizeof(*pixels), MALLOC_CAP_SPIRAM);
    uint16_t *dma = heap_caps_malloc(PANEL_STRIP_PIXELS * sizeof(*dma), MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    ESP_ERROR_CHECK(pixels && dma ? ESP_OK : ESP_ERR_NO_MEM);

    sticks3_screen_t screen = {0};
    sticks3_audio_view_t view = {0};
    uint32_t flash_bytes;
    ESP_ERROR_CHECK(esp_flash_get_size(NULL, &flash_bytes));
    sticks3_menu_t menu = {
        .waveform_speed = STICKS3_WAVE_MEDIUM,
        .battery_percent = -1,
        .about = {
            .firmware_version = esp_app_get_description()->version,
            .serial = device_identity()->serial,
            .flash_mib = flash_bytes / (1024 * 1024),
            .psram_mib = esp_psram_get_size() / (1024 * 1024),
        },
    };
    nvs_handle_t settings;
    ESP_ERROR_CHECK(nvs_open("micbridge", NVS_READWRITE, &settings));
    menu.screen_timeout = load_setting(settings, screen_timeout_key, STICKS3_SCREEN_TIMEOUT_COUNT);
    menu.shutdown_timeout = load_setting(settings, shutdown_timeout_key, STICKS3_SHUTDOWN_TIMEOUT_COUNT);
    menu.shake_enabled = load_setting(settings, shake_key, 2);

    sticks3_orientation_t orientation = {0};
    sticks3_shake_t shake = {0};
    audio_stream_sticks3_view(&view, menu.waveform_speed);
    sticks3_screen_draw(&screen, pixels, sticks3_font, &view, esp_timer_get_time() / 1000);
    flush_frame(panel, done, pixels, dma, false);
    ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(panel, true));
    ESP_ERROR_CHECK(gpio_set_level(BACKLIGHT_GPIO, 1));
    ESP_ERROR_CHECK_WITHOUT_ABORT(sticks3_speaker_start());
    const esp_err_t imu_result = sticks3_imu_start();
    ESP_ERROR_CHECK_WITHOUT_ABORT(imu_result);
    sticks3_screen_idle_t idle = {.last_activity_ms = esp_timer_get_time() / 1000};
    sticks3_shutdown_idle_t shutdown = {0};
    bool on_battery = false;
    uint32_t last_power_poll = idle.last_activity_ms;
    uint32_t last_orientation = 0;
    TickType_t frame_time = xTaskGetTickCount();
    while (1) {
        vTaskDelayUntil(&frame_time, pdMS_TO_TICKS(33));
        const uint32_t now = esp_timer_get_time() / 1000;
        uint32_t events = 0;
        xTaskNotifyWait(0, UINT32_MAX, &events, 0);
        int16_t xyz[3];
        const bool update_orientation = !idle.off && now - last_orientation >= 80;
        const bool motion_read = imu_result == ESP_OK && (menu.shake_enabled || update_orientation) &&
            sticks3_imu_read(xyz);
        if (motion_read && menu.shake_enabled && sticks3_shake_update(&shake, xyz, now)) events |= STICKS3_SHAKE;
        const bool poll_power = now - last_power_poll >= 1000;
        if (poll_power) {
            last_power_poll = now;
            on_battery = menu.shutdown_timeout != STICKS3_SHUTDOWN_NEVER && sticks3_on_battery();
        }
        const bool active = events || (poll_power && (!gpio_get_level(GPIO_NUM_11) || !gpio_get_level(GPIO_NUM_12)));
        if (sticks3_shutdown_due(&shutdown, menu.shutdown_timeout, on_battery, active, now) && poll_power) {
            ESP_ERROR_CHECK_WITHOUT_ABORT(sticks3_power_off());
            shutdown.last_activity_ms = now;
        }
        const bool was_off = idle.off;
        events = sticks3_screen_idle_update(&idle, menu.screen_timeout, events, now);
        if (idle.off) {
            if (!was_off) {
                atomic_store(&screen_off, true);
                ESP_ERROR_CHECK(gpio_set_level(BACKLIGHT_GPIO, 0));
                ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(panel, false));
            }
            continue;
        }
        if (was_off) {
            ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(panel, true));
            ESP_ERROR_CHECK(gpio_set_level(BACKLIGHT_GPIO, 1));
            atomic_store(&screen_off, false);
        }
        audio_stream_sticks3_view(&view, menu.waveform_speed);
        const sticks3_menu_page_t previous_page = menu.page;
        const sticks3_screen_timeout_t previous_screen = menu.screen_timeout;
        const sticks3_shutdown_timeout_t previous_shutdown = menu.shutdown_timeout;
        const bool previous_shake = menu.shake_enabled;
        sticks3_menu_update(&menu, &view, events, now);
        if (menu.page == STICKS3_MENU_ROOT && (poll_power || was_off || previous_page != STICKS3_MENU_ROOT)) {
            menu.battery_percent = sticks3_battery_percent();
        }
        if (menu.screen_timeout != previous_screen) {
            save_setting(settings, screen_timeout_key, menu.screen_timeout);
        }
        if (menu.shutdown_timeout != previous_shutdown) {
            save_setting(settings, shutdown_timeout_key, menu.shutdown_timeout);
        }
        if (menu.shake_enabled != previous_shake) {
            save_setting(settings, shake_key, menu.shake_enabled);
            shake = (sticks3_shake_t){0};
        }
        if (update_orientation && imu_result == ESP_OK) {
            if (motion_read) sticks3_orientation_update(&orientation, xyz, menu.direction_locked);
            last_orientation = now;
        }
        screen.primary_left = orientation.primary_left;
        sticks3_screen_draw(&screen, pixels, sticks3_font, &view, now);
        sticks3_screen_overlay(pixels, sticks3_font, &view, &menu, now);
        flush_frame(panel, done, pixels, dma, orientation.primary_left);
    }
}

esp_err_t sticks3_display_start(void)
{
    sticks3_buttons_init(&buttons, gpio_get_level(GPIO_NUM_11) == 0, gpio_get_level(GPIO_NUM_12) == 0);
    return xTaskCreatePinnedToCore(display_task, "sticks3_lcd", 6144, NULL, 4, &display, 1) == pdPASS ?
        ESP_OK : ESP_ERR_NO_MEM;
}
