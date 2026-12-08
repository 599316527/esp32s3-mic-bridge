cmake_minimum_required(VERSION 3.16)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
include("${CMAKE_CURRENT_LIST_DIR}/firmware-version.cmake")
set(PROJECT_VER "${MICBRIDGE_FIRMWARE_VERSION}")
set(COMPONENTS main)
project(esp32s3_mic)
