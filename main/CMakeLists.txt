idf_component_register(
    SRCS "main.c" "stream_core.c" "stream_opus.c" "audio_stream.c" "usb_microphone.c"
         "usb_descriptors.c" "usb_audio_link.c" "ble_audio.c"
         "audio_protocol.c" "device_identity.c" "device_name.c" "offline_audio.c" "offline_flash.c" "offline_opus.c"
    INCLUDE_DIRS "."
    PRIV_REQUIRES esp_app_format esp_driver_gpio esp_partition esp_psram spi_flash esp_timer nvs_flash usb bt
    WHOLE_ARCHIVE)

idf_component_get_property(tinyusb_lib espressif__tinyusb COMPONENT_LIB)
target_include_directories(${tinyusb_lib} PRIVATE "${CMAKE_CURRENT_LIST_DIR}")
