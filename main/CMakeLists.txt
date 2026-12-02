idf_component_register(
    SRCS "main.c" "stream_core.c" "audio_stream.c" "usb_microphone.c"
         "usb_descriptors.c" "ble_audio.c" "device_identity.c"
    INCLUDE_DIRS "."
    PRIV_REQUIRES esp_psram spi_flash esp_timer nvs_flash usb bt
    WHOLE_ARCHIVE)

idf_component_get_property(tinyusb_lib espressif__tinyusb COMPONENT_LIB)
target_include_directories(${tinyusb_lib} PRIVATE "${CMAKE_CURRENT_LIST_DIR}")
