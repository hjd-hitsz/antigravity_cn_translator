#ifdef _WIN32
#include <windows.h>
#include <io.h>
#include <fcntl.h>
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

int main(int argc, char **argv) {
  if (argc != 3) {
    fprintf(stderr, "Usage: tokenizer <model-dir> <libonnxruntime-genai>\n");
    return 1;
  }

#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  _putenv_s("ORT_DISABLE_TELEMETRY", "1");
  HMODULE library = LoadLibraryA(argv[2]);
  if (!library) {
    fprintf(stderr, "Failed to load %s (error %lu)\n", argv[2], (unsigned long)GetLastError());
    return 1;
  }
#else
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
    if (!proc) return 1;
    memcpy(&result_error, &proc, sizeof(result_error));
  }
#else
  *(void **)(&result_error) = dlsym(library, "OgaResultGetError");
  if (!result_error) return 1;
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
  check(OgaCreateTokenizerFromPath(argv[1], &tokenizer));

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
