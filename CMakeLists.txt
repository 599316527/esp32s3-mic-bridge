cmake_minimum_required(VERSION 3.16)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
include("${CMAKE_CURRENT_LIST_DIR}/firmware-version.cmake")
set(PROJECT_VER "${MICBRIDGE_FIRMWARE_VERSION}")
set(COMPONENTS main)
project(esp32s3_mic)

include(cmake/opus.cmake)
idf_component_get_property(micbridge_lib main COMPONENT_LIB)
target_link_libraries(${micbridge_lib} PRIVATE opus)
