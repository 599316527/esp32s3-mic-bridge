cmake_minimum_required(VERSION 3.17)

set(PICO_BOARD pico CACHE STRING "Pico SDK board")
include($ENV{PICO_SDK_PATH}/external/pico_sdk_import.cmake)
project(micbridge_rp2040 VERSION 0.2.1 LANGUAGES C CXX ASM)

if(NOT PICO_PLATFORM STREQUAL "rp2040")
    message(FATAL_ERROR "MicBridge RP2040 requires an RP2040 board")
endif()

pico_sdk_init()

add_executable(micbridge_rp2040
    main.c
    ../main/stream_core.c
    ../main/audio_protocol.c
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
target_link_libraries(micbridge_rp2040 PRIVATE pico_stdlib pico_unique_id tinyusb_device)
pico_add_extra_outputs(micbridge_rp2040)
