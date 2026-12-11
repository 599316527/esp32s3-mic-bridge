cmake_minimum_required(VERSION 3.17)

set(PICO_BOARD pico CACHE STRING "Pico SDK board")
include($ENV{PICO_SDK_PATH}/external/pico_sdk_import.cmake)
include("${CMAKE_CURRENT_LIST_DIR}/../firmware-version.cmake")
project(micbridge_rp2040 VERSION "${MICBRIDGE_FIRMWARE_VERSION}" LANGUAGES C CXX ASM)

if(NOT PICO_PLATFORM STREQUAL "rp2040")
    message(FATAL_ERROR "MicBridge RP2040 requires an RP2040 board")
endif()

pico_sdk_init()
include(../cmake/opus.cmake)

add_executable(micbridge_rp2040
    main.c
    name_storage.c
    offline_flash.c
    ../main/device_name.c
    ../main/stream_core.c
    ../main/stream_opus.c
    ../main/audio_protocol.c
    ../main/offline_audio.c
    ../main/offline_opus.c
    ../main/usb_descriptors.c
    ../main/usb_audio_link.c
)
set_target_properties(micbridge_rp2040 PROPERTIES LINKER_LANGUAGE C)
target_compile_features(micbridge_rp2040 PRIVATE c_std_11)
target_compile_definitions(micbridge_rp2040 PRIVATE
    MICBRIDGE_RP2040
    MICBRIDGE_FIRMWARE_VERSION="${PROJECT_VERSION}"
)
target_include_directories(micbridge_rp2040 PRIVATE . ../main)
target_link_libraries(micbridge_rp2040 PRIVATE pico_stdlib pico_unique_id hardware_flash hardware_watchdog
    tinyusb_device pico_multicore opus)
pico_add_extra_outputs(micbridge_rp2040)
