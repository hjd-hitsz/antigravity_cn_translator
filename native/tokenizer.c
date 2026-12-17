#ifdef _WIN32
#include <windows.h>
#include <io.h>
#include <fcntl.h>
#include <wchar.h>
#else
#include <dlfcn.h>
#endif

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef void OgaTokenizer;
typedef void OgaSequences;
typedef void OgaResult;

static const char *(*result_error)(const OgaResult *);

static void check(OgaResult *result) {
  if (result) {
    const char *message = result_error ? result_error(result) : "unknown tokenizer error";
    fprintf(stderr, "%s\n", message ? message : "unknown tokenizer error");
    exit(1);
  }
}

#ifdef _WIN32
#define LOAD_SYMBOL(name, result, arguments)                                   \
  result (*name) arguments = NULL;                                             \
  do {                                                                         \
    FARPROC proc = GetProcAddress(library, #name);                             \
    if (!proc) {                                                               \
      fprintf(stderr, "Missing tokenizer symbol: %s\n", #name);                \
      return 1;                                                                \
    }                                                                          \
    memcpy(&name, &proc, sizeof(name));                                        \
  } while (0)
#else
#define LOAD_SYMBOL(name, result, arguments)                                   \
  result (*name) arguments = NULL;                                             \
  do {                                                                         \
    *(void **)(&name) = dlsym(library, #name);                                 \
    if (!name) {                                                               \
      fprintf(stderr, "Missing tokenizer symbol: %s\n", #name);                \
      return 1;                                                                \
    }                                                                          \
  } while (0)
#endif

static int read_exact(void *buffer, size_t length) {
  return fread(buffer, 1, length, stdin) == length;
}

static int write_exact(const void *buffer, size_t length) {
  return fwrite(buffer, 1, length, stdout) == length;
}

static int write_u32(uint32_t value) {
  unsigned char bytes[4];
  bytes[0] = (unsigned char)(value & 0xffu);
  bytes[1] = (unsigned char)((value >> 8) & 0xffu);
  bytes[2] = (unsigned char)((value >> 16) & 0xffu);
  bytes[3] = (unsigned char)((value >> 24) & 0xffu);
  return write_exact(bytes, sizeof(bytes));
}

static uint32_t read_u32(const unsigned char *bytes) {
  return (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) |
         ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
}

#ifdef _WIN32
static wchar_t **parse_wide_cmdline(const wchar_t *cmdline, int *out_argc) {
  int cap = 8;
  int count = 0;
  wchar_t **args = (wchar_t **)malloc((size_t)cap * sizeof(wchar_t *));
  if (!args) return NULL;
  const wchar_t *p = cmdline;
  while (*p) {
    while (*p == L' ' || *p == L'\t') p++;
    if (!*p) break;
    size_t len = wcslen(p);
    wchar_t *buf = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
    if (!buf) {
      for (int i = 0; i < count; i++) free(args[i]);
      free(args);
      return NULL;
    }
    size_t out = 0;
    bool in_quotes = false;
    while (*p) {
      size_t backslashes = 0;
      while (*p == L'\\') {
        backslashes++;
        p++;
      }
      if (*p == L'"') {
        for (size_t i = 0; i < backslashes / 2; i++) buf[out++] = L'\\';
        if (backslashes % 2 == 0) {
          if (in_quotes && p[1] == L'"') {
            buf[out++] = L'"';
            p += 2;
          } else {
            in_quotes = !in_quotes;
            p++;
          }
        } else {
          buf[out++] = L'"';
          p++;
        }
      } else {
        for (size_t i = 0; i < backslashes; i++) buf[out++] = L'\\';
        if (!*p || (!in_quotes && (*p == L' ' || *p == L'\t'))) break;
        buf[out++] = *p++;
      }
    }
    buf[out] = L'\0';
    if (count >= cap) {
      cap *= 2;
      wchar_t **next = (wchar_t **)realloc(args, (size_t)cap * sizeof(wchar_t *));
      if (!next) {
        free(buf);
        for (int i = 0; i < count; i++) free(args[i]);
        free(args);
        return NULL;
      }
      args = next;
    }
    args[count++] = buf;
  }
  *out_argc = count;
  return args;
}

static char *wide_to_utf8(const wchar_t *wide) {
  int needed = WideCharToMultiByte(CP_UTF8, 0, wide, -1, NULL, 0, NULL, NULL);
  if (needed <= 0) return NULL;
  char *utf8 = (char *)malloc((size_t)needed);
  if (!utf8) return NULL;
  if (WideCharToMultiByte(CP_UTF8, 0, wide, -1, utf8, needed, NULL, NULL) <= 0) {
    free(utf8);
    return NULL;
  }
  return utf8;
}
#ifndef LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR
#define LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR 0x00000100
#endif
#ifndef LOAD_LIBRARY_SEARCH_DEFAULT_DIRS
#define LOAD_LIBRARY_SEARCH_DEFAULT_DIRS 0x00001000
#endif

static HMODULE load_dll_with_dir(const wchar_t *dll_path) {
  HMODULE mod = LoadLibraryExW(
      dll_path,
      NULL,
      LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
  if (!mod) {
    mod = LoadLibraryW(dll_path);
  }
  return mod;
}

static void preload_sibling_ort_dll(void) {
  wchar_t exe_path[32768];
  DWORD n = GetModuleFileNameW(NULL, exe_path, (DWORD)(sizeof(exe_path) / sizeof(exe_path[0])));
  if (n == 0 || n >= sizeof(exe_path) / sizeof(exe_path[0])) return;
  wchar_t *slash = wcsrchr(exe_path, L'\\');
  wchar_t *fslash = wcsrchr(exe_path, L'/');
  if (fslash && (!slash || fslash > slash)) slash = fslash;
  if (!slash) return;
  size_t prefix_len = (size_t)(slash - exe_path + 1);
  const wchar_t *dll_name = L"onnxruntime.dll";
  size_t dll_name_len = wcslen(dll_name);
  if (prefix_len + dll_name_len + 1 > sizeof(exe_path) / sizeof(exe_path[0])) return;
  memcpy(exe_path + prefix_len, dll_name, (dll_name_len + 1) * sizeof(wchar_t));
  if (GetFileAttributesW(exe_path) != INVALID_FILE_ATTRIBUTES) {
    (void)load_dll_with_dir(exe_path);
  }
}
#endif

int main(int argc, char **argv) {
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  _putenv_s("ORT_DISABLE_TELEMETRY", "1");

  int wargc = 0;
  wchar_t **wargv = parse_wide_cmdline(GetCommandLineW(), &wargc);
  if (!wargv || (wargc != 3 && wargc != 4)) {
    fprintf(stderr, "Usage: tokenizer <model-dir> <libonnxruntime-genai> [onnxruntime-dll]\n");
    if (wargv) {
      for (int i = 0; i < wargc; i++) free(wargv[i]);
      free(wargv);
    }
    return 1;
  }
  char *model_dir_utf8 = wide_to_utf8(wargv[1]);
  if (!model_dir_utf8) {
    fprintf(stderr, "Failed to encode model-dir as UTF-8\n");
    for (int i = 0; i < wargc; i++) free(wargv[i]);
    free(wargv);
    return 1;
  }
  if (wargc == 4 && wargv[3][0] != L'\0') {
    HMODULE ort_lib = load_dll_with_dir(wargv[3]);
    if (!ort_lib) {
      DWORD err = GetLastError();
      char *ort_utf8 = wide_to_utf8(wargv[3]);
      fprintf(stderr, "Failed to load %s (error %lu)\n", ort_utf8 ? ort_utf8 : "<onnxruntime>", (unsigned long)err);
      free(ort_utf8);
      free(model_dir_utf8);
      for (int i = 0; i < wargc; i++) free(wargv[i]);
      free(wargv);
      return 1;
    }
  } else {
    preload_sibling_ort_dll();
  }
  HMODULE library = load_dll_with_dir(wargv[2]);
  if (!library) {
    DWORD err = GetLastError();
    char *lib_utf8 = wide_to_utf8(wargv[2]);
    fprintf(stderr, "Failed to load %s (error %lu)\n", lib_utf8 ? lib_utf8 : "<runtime>", (unsigned long)err);
    free(lib_utf8);
    free(model_dir_utf8);
    for (int i = 0; i < wargc; i++) free(wargv[i]);
    free(wargv);
    return 1;
  }
  for (int i = 0; i < wargc; i++) free(wargv[i]);
  free(wargv);
  (void)argc;
  (void)argv;
#else
  if (argc != 3) {
    fprintf(stderr, "Usage: tokenizer <model-dir> <libonnxruntime-genai>\n");
    return 1;
  }
  const char *model_dir_utf8 = argv[1];
  setenv("ORT_DISABLE_TELEMETRY", "1", 1);
  void *library = dlopen(argv[2], RTLD_NOW | RTLD_LOCAL);
  if (!library) {
    fprintf(stderr, "%s\n", dlerror());
    return 1;
  }
#endif

  result_error = NULL;
#ifdef _WIN32
  {
    FARPROC proc = GetProcAddress(library, "OgaResultGetError");
    if (!proc) {
      fprintf(stderr, "Missing tokenizer symbol: OgaResultGetError\n");
      free(model_dir_utf8);
      return 1;
    }
    memcpy(&result_error, &proc, sizeof(result_error));
  }
#else
  *(void **)(&result_error) = dlsym(library, "OgaResultGetError");
  if (!result_error) {
    fprintf(stderr, "Missing tokenizer symbol: OgaResultGetError\n");
    return 1;
  }
#endif

  LOAD_SYMBOL(OgaCreateTokenizerFromPath, OgaResult *, (const char *, OgaTokenizer **));
  LOAD_SYMBOL(OgaCreateSequences, OgaResult *, (OgaSequences **));
  LOAD_SYMBOL(OgaTokenizerEncode, OgaResult *, (const OgaTokenizer *, const char *, OgaSequences *));
  LOAD_SYMBOL(OgaSequencesGetSequenceCount, size_t, (const OgaSequences *, size_t));
  LOAD_SYMBOL(OgaSequencesGetSequenceData, const int32_t *, (const OgaSequences *, size_t));
  LOAD_SYMBOL(OgaTokenizerDecode, OgaResult *, (const OgaTokenizer *, const int32_t *, size_t, const char **));
  LOAD_SYMBOL(OgaDestroyString, void, (const char *));
  LOAD_SYMBOL(OgaDestroySequences, void, (OgaSequences *));
  LOAD_SYMBOL(OgaDestroyTokenizer, void, (OgaTokenizer *));
  LOAD_SYMBOL(OgaShutdown, void, (void));
  LOAD_SYMBOL(OgaSetTelemetryEnabled, void, (bool));

  OgaSetTelemetryEnabled(false);

  OgaTokenizer *tokenizer = NULL;
  check(OgaCreateTokenizerFromPath(model_dir_utf8, &tokenizer));
#ifdef _WIN32
  free(model_dir_utf8);
#endif

  unsigned char header[5];
  while (fread(header, 1, sizeof(header), stdin) == sizeof(header)) {
    uint32_t length = read_u32(header + 1);
    if (length > 4u * 1024u * 1024u) {
      fprintf(stderr, "Frame too large: %u\n", length);
      return 1;
    }
    char *input = (char *)malloc((size_t)length + 1u);
    if (!input) return 1;
    if (length > 0 && !read_exact(input, length)) {
      free(input);
      return 1;
    }
    input[length] = '\0';

    if (header[0] == 'E') {
      OgaSequences *sequences = NULL;
      check(OgaCreateSequences(&sequences));
      check(OgaTokenizerEncode(tokenizer, input, sequences));
      size_t count = OgaSequencesGetSequenceCount(sequences, 0);
      const int32_t *ids = OgaSequencesGetSequenceData(sequences, 0);
      if (count > (size_t)(4u * 1024u * 1024u / sizeof(int32_t))) {
        OgaDestroySequences(sequences);
        free(input);
        return 1;
      }
      uint32_t bytes = (uint32_t)(count * sizeof(int32_t));
      if (!write_u32(bytes) || (bytes > 0 && !write_exact(ids, bytes))) {
        OgaDestroySequences(sequences);
        free(input);
        return 1;
      }
      OgaDestroySequences(sequences);
    } else if (header[0] == 'D' && length % sizeof(int32_t) == 0) {
      const char *decoded = NULL;
      check(OgaTokenizerDecode(tokenizer, (const int32_t *)input, length / sizeof(int32_t), &decoded));
      uint32_t bytes = decoded ? (uint32_t)strlen(decoded) : 0u;
      if (!write_u32(bytes) || (bytes > 0 && !write_exact(decoded, bytes))) {
        if (decoded) OgaDestroyString(decoded);
        free(input);
        return 1;
      }
      if (decoded) OgaDestroyString(decoded);
    } else {
      free(input);
      return 1;
    }

    fflush(stdout);
    free(input);
  }

  OgaDestroyTokenizer(tokenizer);
  OgaShutdown();
#ifdef _WIN32
  FreeLibrary(library);
#else
  dlclose(library);
#endif
  return 0;
}
