cmake_minimum_required(VERSION 4.0)

find_package(cmake-bare REQUIRED PATHS node_modules/cmake-bare)

project(capy_pdfium C CXX)

bare_target(target)

if(NOT target STREQUAL "wasi-wasm32")
  message(FATAL_ERROR "capy-pdfium builds only for wasi-wasm32 (bare-make generate --platform wasi --arch wasm32)")
endif()

set(PDFIUM_ROOT "" CACHE PATH "A PDFium checkout with the dependencies deps.txt pins")
set(PDFIUM_GEN "${CMAKE_CURRENT_BINARY_DIR}/gen")

# The Bare headers this folder pins, rather than the newest: the addon is built for the libjs ABI
# they declare, which bare-wasm-abi implements in JavaScript
add_library(bare::headers INTERFACE IMPORTED)

target_include_directories(
  bare::headers
  INTERFACE
    "${CMAKE_CURRENT_LIST_DIR}/node_modules/bare-headers/include"
)

# The source paths the code names (__FILE__, in Abseil's logging) as they are in the checkout, never
# the folders of the computer that built it
add_compile_options(
  "-ffile-prefix-map=${PDFIUM_ROOT}=pdfium"
  "-ffile-prefix-map=${CMAKE_CURRENT_LIST_DIR}=capy-pdfium"
)

include(pdfium-libs.cmake)

add_bare_module(capy_pdfium)

target_sources(${capy_pdfium} PRIVATE binding.c)

target_include_directories(${capy_pdfium} PRIVATE "${PDFIUM_ROOT}/public")

target_link_libraries(${capy_pdfium} PRIVATE ${PDFIUM_LIBRARIES})

set_target_properties(${capy_pdfium}_module PROPERTIES LINKER_LANGUAGE CXX)

# A hostile PDF can claim no more than 1 GiB of linear memory before the addon traps, and PDFium's
# recursive parsers get a 4 MiB stack rather than wasm-ld's 64 KiB. wasi-libc's emulated mmap and
# getpid stand in for the two calls PDFium's code names that WASI lacks, so the module imports
# nothing but the ABI and WASI.
target_link_options(
  ${capy_pdfium}_module
  PRIVATE
    -Wl,--max-memory=1073741824
    -Wl,-z,stack-size=4194304
    -Wl,--gc-sections
    -lwasi-emulated-mman
    -lwasi-emulated-getpid
)

if(CMAKE_STRIP)
  add_custom_command(
    TARGET ${capy_pdfium}_module
    POST_BUILD
    COMMAND ${CMAKE_STRIP} --strip-all $<TARGET_FILE:${capy_pdfium}_module>
  )
endif()
