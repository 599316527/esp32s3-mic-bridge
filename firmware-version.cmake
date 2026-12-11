set(micbridge_version_file "${CMAKE_CURRENT_LIST_DIR}/cli/version.txt")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${micbridge_version_file}")
file(STRINGS "${micbridge_version_file}" MICBRIDGE_FIRMWARE_VERSION)
