#include <stddef.h>
#include <stdint.h>

#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#else
#include <openssl/sha.h>
#endif

int sanguine_sha256(const unsigned char *data, size_t length,
                    unsigned char *out, size_t capacity) {
    if (capacity != 32 || length > UINT32_MAX) return 0;
#ifdef __APPLE__
    return CC_SHA256(data, (CC_LONG)length, out) != NULL;
#else
    return SHA256(data, length, out) != NULL;
#endif
}
