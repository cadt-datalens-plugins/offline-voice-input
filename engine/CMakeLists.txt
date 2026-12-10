cmake_minimum_required(VERSION 3.24)
project(cadt_voice_engine LANGUAGES C CXX)

set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
set(BUILD_SHARED_LIBS ON)
set(WHISPER_BUILD_EXAMPLES OFF)
set(WHISPER_BUILD_TESTS OFF)
set(WHISPER_BUILD_SERVER OFF)
# 由 ggml 按本机指令集选择基础 x64 或 AVX2 后端。
set(GGML_NATIVE OFF)
set(GGML_OPENMP OFF)
set(GGML_BACKEND_DL ON)
set(GGML_CPU_ALL_VARIANTS ON)
set(CMAKE_POLICY_DEFAULT_CMP0077 NEW)

include(FetchContent)
set(WHISPER_ARCHIVE
    "https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/96ec4d9823e9d0211944172da35f9f29134af990"
    CACHE STRING "whisper.cpp 1.9.6 源码归档 URL 或本地路径")
if(NOT WHISPER_ARCHIVE MATCHES "^https://")
    file(TO_CMAKE_PATH "${WHISPER_ARCHIVE}" WHISPER_ARCHIVE)
endif()
FetchContent_Declare(whisper_cpp
    URL "${WHISPER_ARCHIVE}"
    URL_HASH SHA256=4d46e659151f31535b3947e322a58b0c604d3cbe93dfb284294e989a19d25ad7
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    PATCH_COMMAND "${CMAKE_COMMAND}" "-DSOURCE=<SOURCE_DIR>" -P "${CMAKE_CURRENT_SOURCE_DIR}/patch-whisper.cmake"
)
FetchContent_MakeAvailable(whisper_cpp)

add_executable(cadt-voice engine.cpp)
target_compile_features(cadt-voice PRIVATE cxx_std_17)
target_include_directories(cadt-voice PRIVATE "${whisper_cpp_SOURCE_DIR}/examples/server")
target_compile_definitions(cadt-voice PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
target_compile_options(cadt-voice PRIVATE /utf-8)
target_link_libraries(cadt-voice PRIVATE whisper ggml ws2_32)
configure_file("${whisper_cpp_SOURCE_DIR}/LICENSE" "${CMAKE_BINARY_DIR}/whisper-cpp-LICENSE.txt" COPYONLY)
