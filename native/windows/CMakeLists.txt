cmake_minimum_required(VERSION 3.20)
project(EasyRemoteWinNative LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(ER_BIN_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../bin")

add_executable(easyremote-win-engine EasyRemoteWinEngine.cpp)
set_target_properties(easyremote-win-engine PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${ER_BIN_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${ER_BIN_DIR}"
)

add_executable(easyremote-win-input EasyRemoteWinInput.cpp)
set_target_properties(easyremote-win-input PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${ER_BIN_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${ER_BIN_DIR}"
)

if (WIN32)
  target_link_libraries(easyremote-win-engine PRIVATE d3d11 dxgi mfplat mfreadwrite mfuuid mf strmiids ole32 oleaut32)
  target_link_libraries(easyremote-win-input PRIVATE user32 ole32 oleaut32)
endif()
