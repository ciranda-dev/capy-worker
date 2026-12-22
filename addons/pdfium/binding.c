// The PDF reader that Capy runs in its worker: PDFium compiled to WebAssembly and loaded through
// bare-wasm-abi, so a memory bug a hostile PDF finds stays in this addon's own linear memory. It
// does only what presenting a PDF in a call needs: take a document's bytes (no file system: the
// addon is given no WASI capabilities), count its pages, measure one, draw one into an RGBA
// buffer at a size the caller picks, and read a page's text. Every draw has a deadline, checked
// by PDFium's own progressive renderer between the objects it paints; reading text has none.

#include <bare/module.h>
#include <fpdf_progressive.h>
#include <fpdf_text.h>
#include <fpdfview.h>
#include <js.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

// At most this many documents open at once. A handle is an index into the table, never a
// pointer, so a wrong number from JavaScript names no memory.
#define CAPY_PDFIUM_DOCS 8

// The largest page this addon draws, in pixels on a side and in all. The caller has its own,
// smaller budget; these hold even if it didn't.
#define CAPY_PDFIUM_MAX_SIDE 8192
#define CAPY_PDFIUM_MAX_PIXELS (4096 * 4096)

#define CAPY_PDFIUM_MAX_TEXT 65536

typedef struct {
  FPDF_DOCUMENT doc;
  void *bytes;
  size_t size;
} capy_pdfium_doc_t;

static capy_pdfium_doc_t capy_pdfium_docs[CAPY_PDFIUM_DOCS];

static bool capy_pdfium_ready = false;

static int
capy_pdfium__throw(js_env_t *env, const char *code, const char *message) {
  js_throw_error(env, code, message);
  return -1;
}

static int
capy_pdfium__throw_last(js_env_t *env) {
  switch (FPDF_GetLastError()) {
  case FPDF_ERR_FILE:
    return capy_pdfium__throw(env, "PDF_FILE", "The file could not be read");
  case FPDF_ERR_FORMAT:
    return capy_pdfium__throw(env, "PDF_FORMAT", "The file is not a PDF, or is damaged");
  case FPDF_ERR_PASSWORD:
    return capy_pdfium__throw(env, "PDF_PASSWORD", "The PDF needs a password");
  case FPDF_ERR_SECURITY:
    return capy_pdfium__throw(env, "PDF_SECURITY", "The PDF's security handler is not supported");
  case FPDF_ERR_PAGE:
    return capy_pdfium__throw(env, "PDF_PAGE", "The page could not be read");
  default:
    return capy_pdfium__throw(env, "PDF_UNKNOWN", "The PDF could not be opened");
  }
}

static int
capy_pdfium__args(js_env_t *env, js_callback_info_t *info, js_value_t **argv, size_t want) {
  size_t argc = want;
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  if (err < 0) return err;
  if (argc < want) return capy_pdfium__throw(env, "PDF_ARGUMENT", "Missing argument");
  return 0;
}

static int
capy_pdfium__uint32(js_env_t *env, js_value_t *value, uint32_t *result) {
  bool is;
  int err = js_is_number(env, value, &is);
  if (err < 0) return err;
  if (!is) return capy_pdfium__throw(env, "PDF_ARGUMENT", "Expected a number");
  return js_get_value_uint32(env, value, result);
}

static int
capy_pdfium__doc(js_env_t *env, js_value_t *value, capy_pdfium_doc_t **result) {
  uint32_t handle;
  int err = capy_pdfium__uint32(env, value, &handle);
  if (err < 0) return err;
  if (handle >= CAPY_PDFIUM_DOCS || capy_pdfium_docs[handle].doc == NULL) {
    return capy_pdfium__throw(env, "PDF_CLOSED", "The document is not open");
  }
  *result = &capy_pdfium_docs[handle];
  return 0;
}

static int
capy_pdfium__page(js_env_t *env, capy_pdfium_doc_t *doc, js_value_t *value, int *result) {
  uint32_t index;
  int err = capy_pdfium__uint32(env, value, &index);
  if (err < 0) return err;
  int count = FPDF_GetPageCount(doc->doc);
  if (index >= (uint32_t) count) return capy_pdfium__throw(env, "PDF_PAGE", "No such page");
  *result = (int) index;
  return 0;
}

// reserve(size): room in the addon's memory for a document of `size` bytes, which fill() writes
// a piece at a time (so a large file is never in this memory twice) and open() then reads, for as
// long as the document is open. Returns the document's handle.
static js_value_t *
capy_pdfium_reserve(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[1];
  if (capy_pdfium__args(env, info, argv, 1) < 0) return NULL;

  uint32_t size;
  if (capy_pdfium__uint32(env, argv[0], &size) < 0) return NULL;

  if (size == 0) {
    capy_pdfium__throw(env, "PDF_FORMAT", "The file is empty");
    return NULL;
  }

  int handle = -1;
  for (int i = 0; i < CAPY_PDFIUM_DOCS; i++) {
    if (capy_pdfium_docs[i].doc == NULL && capy_pdfium_docs[i].bytes == NULL) {
      handle = i;
      break;
    }
  }
  if (handle < 0) {
    capy_pdfium__throw(env, "PDF_BUSY", "Too many documents are open");
    return NULL;
  }

  void *bytes = malloc(size);
  if (bytes == NULL) {
    capy_pdfium__throw(env, "PDF_MEMORY", "Not enough memory for the file");
    return NULL;
  }

  capy_pdfium_docs[handle].bytes = bytes;
  capy_pdfium_docs[handle].size = size;

  js_value_t *result;
  if (js_create_uint32(env, (uint32_t) handle, &result) < 0) return NULL;
  return result;
}

// fill(handle, offset, chunk): a piece of the file, where it goes in it
static js_value_t *
capy_pdfium_fill(js_env_t *env, js_callback_info_t *info) {
  int err;

  js_value_t *argv[3];
  if (capy_pdfium__args(env, info, argv, 3) < 0) return NULL;

  uint32_t handle, offset;
  if (capy_pdfium__uint32(env, argv[0], &handle) < 0) return NULL;
  if (capy_pdfium__uint32(env, argv[1], &offset) < 0) return NULL;

  if (handle >= CAPY_PDFIUM_DOCS || capy_pdfium_docs[handle].bytes == NULL || capy_pdfium_docs[handle].doc != NULL) {
    capy_pdfium__throw(env, "PDF_CLOSED", "No document is waiting for its bytes");
    return NULL;
  }

  bool is;
  err = js_is_typedarray(env, argv[2], &is);
  if (err < 0) return NULL;
  if (!is) {
    capy_pdfium__throw(env, "PDF_ARGUMENT", "Expected the file's bytes");
    return NULL;
  }

  void *data;
  size_t len;
  err = js_get_typedarray_info(env, argv[2], NULL, &data, &len, NULL, NULL);
  if (err < 0) return NULL;

  size_t size = capy_pdfium_docs[handle].size;
  if (offset > size || len > size - offset) {
    capy_pdfium__throw(env, "PDF_ARGUMENT", "The piece doesn't fit the file");
    return NULL;
  }

  memcpy((uint8_t *) capy_pdfium_docs[handle].bytes + offset, data, len);
  return NULL;
}

// open(handle, password?): PDFium reads the bytes fill() wrote. A document that doesn't open lets
// its handle go
static js_value_t *
capy_pdfium_open(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];
  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  if (err < 0) return NULL;
  if (argc < 1) {
    capy_pdfium__throw(env, "PDF_ARGUMENT", "Missing argument");
    return NULL;
  }

  uint32_t handle;
  if (capy_pdfium__uint32(env, argv[0], &handle) < 0) return NULL;

  if (handle >= CAPY_PDFIUM_DOCS || capy_pdfium_docs[handle].bytes == NULL || capy_pdfium_docs[handle].doc != NULL) {
    capy_pdfium__throw(env, "PDF_CLOSED", "No document is waiting to open");
    return NULL;
  }

  char password[256] = {0};
  if (argc > 1) {
    js_value_type_t type;
    err = js_typeof(env, argv[1], &type);
    if (err < 0) return NULL;
    if (type == js_string) {
      size_t written;
      err = js_get_value_string_utf8(env, argv[1], (utf8_t *) password, sizeof(password) - 1, &written);
      if (err < 0) return NULL;
      password[written] = '\0';
    }
  }

  capy_pdfium_doc_t *slot = &capy_pdfium_docs[handle];
  FPDF_DOCUMENT doc = FPDF_LoadMemDocument64(slot->bytes, slot->size, password[0] ? password : NULL);
  if (doc == NULL) {
    capy_pdfium__throw_last(env);
    free(slot->bytes);
    slot->bytes = NULL;
    slot->size = 0;
    return NULL;
  }

  slot->doc = doc;
  return NULL;
}

static js_value_t *
capy_pdfium_close(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[1];
  if (capy_pdfium__args(env, info, argv, 1) < 0) return NULL;

  uint32_t handle;
  if (capy_pdfium__uint32(env, argv[0], &handle) < 0) return NULL;

  if (handle < CAPY_PDFIUM_DOCS) {
    capy_pdfium_doc_t *slot = &capy_pdfium_docs[handle];
    if (slot->doc != NULL) FPDF_CloseDocument(slot->doc);
    free(slot->bytes);
    slot->doc = NULL;
    slot->bytes = NULL;
    slot->size = 0;
  }

  return NULL;
}

static js_value_t *
capy_pdfium_page_count(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[1];
  if (capy_pdfium__args(env, info, argv, 1) < 0) return NULL;

  capy_pdfium_doc_t *doc;
  if (capy_pdfium__doc(env, argv[0], &doc) < 0) return NULL;

  js_value_t *result;
  if (js_create_int32(env, FPDF_GetPageCount(doc->doc), &result) < 0) return NULL;
  return result;
}

// pageSize(handle, index): [width, height] in PDF points, as the page is shown (its rotation applied).
static js_value_t *
capy_pdfium_page_size(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[2];
  if (capy_pdfium__args(env, info, argv, 2) < 0) return NULL;

  capy_pdfium_doc_t *doc;
  if (capy_pdfium__doc(env, argv[0], &doc) < 0) return NULL;

  int index;
  if (capy_pdfium__page(env, doc, argv[1], &index) < 0) return NULL;

  FS_SIZEF size;
  if (!FPDF_GetPageSizeByIndexF(doc->doc, index, &size)) {
    capy_pdfium__throw(env, "PDF_PAGE", "The page could not be read");
    return NULL;
  }

  js_value_t *result, *width, *height;
  if (js_create_array_with_length(env, 2, &result) < 0) return NULL;
  if (js_create_double(env, size.width, &width) < 0) return NULL;
  if (js_create_double(env, size.height, &height) < 0) return NULL;
  if (js_set_element(env, result, 0, width) < 0) return NULL;
  if (js_set_element(env, result, 1, height) < 0) return NULL;
  return result;
}

typedef struct {
  IFSDK_PAUSE pause;
  struct timespec deadline;
  bool expired;
} capy_pdfium_pause_t;

static FPDF_BOOL
capy_pdfium__need_to_pause(IFSDK_PAUSE *self) {
  capy_pdfium_pause_t *pause = (capy_pdfium_pause_t *) self;
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  if (now.tv_sec > pause->deadline.tv_sec || (now.tv_sec == pause->deadline.tv_sec && now.tv_nsec >= pause->deadline.tv_nsec)) {
    pause->expired = true;
  }
  return pause->expired;
}

// render(handle, index, width, height, ms): the page drawn at width × height pixels on white, as
// RGBA in an ArrayBuffer. PDFium draws straight into the buffer that becomes the result, and gives
// up when the deadline passes.
static js_value_t *
capy_pdfium_render(js_env_t *env, js_callback_info_t *info) {
  int err;

  js_value_t *argv[5];
  if (capy_pdfium__args(env, info, argv, 5) < 0) return NULL;

  capy_pdfium_doc_t *doc;
  if (capy_pdfium__doc(env, argv[0], &doc) < 0) return NULL;

  int index;
  if (capy_pdfium__page(env, doc, argv[1], &index) < 0) return NULL;

  uint32_t width, height, ms;
  if (capy_pdfium__uint32(env, argv[2], &width) < 0) return NULL;
  if (capy_pdfium__uint32(env, argv[3], &height) < 0) return NULL;
  if (capy_pdfium__uint32(env, argv[4], &ms) < 0) return NULL;

  if (width == 0 || height == 0 || width > CAPY_PDFIUM_MAX_SIDE || height > CAPY_PDFIUM_MAX_SIDE || (uint64_t) width * height > CAPY_PDFIUM_MAX_PIXELS) {
    capy_pdfium__throw(env, "PDF_LIMIT", "The page is too large to draw");
    return NULL;
  }

  size_t stride = (size_t) width * 4;
  size_t len = stride * height;

  void *data;
  js_value_t *result;
  err = js_create_arraybuffer(env, len, &data, &result);
  if (err < 0) return NULL;

  FPDF_PAGE page = FPDF_LoadPage(doc->doc, index);
  if (page == NULL) {
    capy_pdfium__throw(env, "PDF_PAGE", "The page could not be read");
    return NULL;
  }

  FPDF_BITMAP bitmap = FPDFBitmap_CreateEx((int) width, (int) height, FPDFBitmap_BGRA, data, (int) stride);
  if (bitmap == NULL) {
    FPDF_ClosePage(page);
    capy_pdfium__throw(env, "PDF_MEMORY", "Not enough memory to draw the page");
    return NULL;
  }

  FPDFBitmap_FillRect(bitmap, 0, 0, (int) width, (int) height, 0xFFFFFFFF);

  capy_pdfium_pause_t pause = {.expired = false};
  pause.pause.version = 1;
  pause.pause.NeedToPauseNow = capy_pdfium__need_to_pause;
  clock_gettime(CLOCK_MONOTONIC, &pause.deadline);
  pause.deadline.tv_sec += ms / 1000;
  pause.deadline.tv_nsec += (long) (ms % 1000) * 1000000L;
  if (pause.deadline.tv_nsec >= 1000000000L) {
    pause.deadline.tv_sec += 1;
    pause.deadline.tv_nsec -= 1000000000L;
  }

  // Annotations are drawn as a viewer shows them; FPDF_REVERSE_BYTE_ORDER makes the pixels RGBA.
  int flags = FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER;
  int status = FPDF_RenderPageBitmap_Start(bitmap, page, 0, 0, (int) width, (int) height, 0, flags, &pause.pause);
  while (status == FPDF_RENDER_TOBECONTINUED && !pause.expired) {
    status = FPDF_RenderPage_Continue(page, &pause.pause);
  }
  FPDF_RenderPage_Close(page);
  FPDFBitmap_Destroy(bitmap);
  FPDF_ClosePage(page);

  if (pause.expired && status != FPDF_RENDER_DONE) {
    capy_pdfium__throw(env, "PDF_TIMEOUT", "The page took too long to draw");
    return NULL;
  }
  if (status != FPDF_RENDER_DONE) {
    capy_pdfium__throw(env, "PDF_PAGE", "The page could not be drawn");
    return NULL;
  }

  // PDFium leaves the alpha of what it painted as it was; the page is opaque.
  uint8_t *pixels = (uint8_t *) data;
  for (size_t i = 3; i < len; i += 4) pixels[i] = 255;

  return result;
}

// text(handle, index, max): the page's text as PDFium reads it, at most `max` UTF-16 units.
static js_value_t *
capy_pdfium_text(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[3];
  if (capy_pdfium__args(env, info, argv, 3) < 0) return NULL;

  capy_pdfium_doc_t *doc;
  if (capy_pdfium__doc(env, argv[0], &doc) < 0) return NULL;

  int index;
  if (capy_pdfium__page(env, doc, argv[1], &index) < 0) return NULL;

  uint32_t max;
  if (capy_pdfium__uint32(env, argv[2], &max) < 0) return NULL;
  if (max > CAPY_PDFIUM_MAX_TEXT) max = CAPY_PDFIUM_MAX_TEXT;

  FPDF_PAGE page = FPDF_LoadPage(doc->doc, index);
  if (page == NULL) {
    capy_pdfium__throw(env, "PDF_PAGE", "The page could not be read");
    return NULL;
  }

  FPDF_TEXTPAGE text = FPDFText_LoadPage(page);

  int count = FPDFText_CountChars(text);
  if ((uint32_t) count > max) count = (int) max;

  // GetText adds a closing zero
  unsigned short *units = malloc(((size_t) count + 1) * sizeof(unsigned short));
  if (units == NULL) {
    FPDFText_ClosePage(text);
    FPDF_ClosePage(page);
    capy_pdfium__throw(env, "PDF_MEMORY", "Not enough memory for the page's text");
    return NULL;
  }

  int written = count > 0 ? FPDFText_GetText(text, 0, count, units) : 0;
  FPDFText_ClosePage(text);
  FPDF_ClosePage(page);

  js_value_t *result;
  int err = js_create_string_utf16le(env, (utf16_t *) units, written > 0 ? (size_t) written - 1 : 0, &result);
  free(units);
  if (err < 0) return NULL;
  return result;
}

static js_value_t *
capy_pdfium_exports(js_env_t *env, js_value_t *exports) {
  int err;

  if (!capy_pdfium_ready) {
    FPDF_LIBRARY_CONFIG config;
    memset(&config, 0, sizeof(config));
    config.version = 2;
    FPDF_InitLibraryWithConfig(&config);
    capy_pdfium_ready = true;
  }

#define V(name, fn) \
  { \
    js_value_t *val; \
    err = js_create_function(env, name, -1, fn, NULL, &val); \
    if (err < 0) return NULL; \
    err = js_set_named_property(env, exports, name, val); \
    if (err < 0) return NULL; \
  }

  V("reserve", capy_pdfium_reserve)
  V("fill", capy_pdfium_fill)
  V("open", capy_pdfium_open)
  V("close", capy_pdfium_close)
  V("pageCount", capy_pdfium_page_count)
  V("pageSize", capy_pdfium_page_size)
  V("render", capy_pdfium_render)
  V("text", capy_pdfium_text)
#undef V

  return exports;
}

BARE_MODULE(capy_pdfium, capy_pdfium_exports)
