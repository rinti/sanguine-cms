#define __STDC_WANT_LIB_EXT1__ 1
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#include <CommonCrypto/CommonHMAC.h>
typedef CC_SHA256_CTX sanguine_sha256_ctx_t;
#else
#include <openssl/crypto.h>
#include <openssl/hmac.h>
#include <openssl/sha.h>
typedef SHA256_CTX sanguine_sha256_ctx_t;
#endif

static void sanguine_zeroize(void *ptr, size_t len) {
    if (!ptr || len == 0) return;
#ifdef __APPLE__
    (void)memset_s(ptr, len, 0, len);
#else
    OPENSSL_cleanse(ptr, len);
#endif
}

int sanguine_ct_equal(const unsigned char *a, size_t a_len,
                      const unsigned char *b, size_t b_len) {
    if (!a || !b || a_len == 0 || a_len != b_len) return 0;
#ifdef __APPLE__
    return timingsafe_bcmp(a, b, a_len) == 0 ? 1 : 0;
#else
    return CRYPTO_memcmp(a, b, a_len) == 0 ? 1 : 0;
#endif
}

#define SANGUINE_SHA256_STATE_BYTES 256
_Static_assert(sizeof(sanguine_sha256_ctx_t) <= SANGUINE_SHA256_STATE_BYTES,
               "SHA-256 context exceeds fixed state buffer");

int sanguine_hmac_sha256(const unsigned char *key, size_t key_len,
                         const unsigned char *data, size_t length,
                         unsigned char *out, size_t capacity) {
    if (key_len < 32 || key_len > 4096 || capacity != 32) return 0;
#ifdef __APPLE__
    CCHmac(kCCHmacAlgSHA256, key, key_len, data, length, out);
    return 1;
#else
    unsigned int written = 0;
    return HMAC(EVP_sha256(), key, (int)key_len, data, length, out, &written) != NULL && written == 32;
#endif
}

int sanguine_sha256(const unsigned char *data, size_t length,
                    unsigned char *out, size_t capacity) {
    if (capacity != 32 || length > UINT32_MAX) return 0;
#ifdef __APPLE__
    return CC_SHA256(data, (CC_LONG)length, out) != NULL;
#else
    return SHA256(data, length, out) != NULL;
#endif
}

int sanguine_sha256_init(unsigned char *state, size_t state_len) {
    if (state_len < sizeof(sanguine_sha256_ctx_t)) return 0;
    sanguine_sha256_ctx_t ctx;
#ifdef __APPLE__
    if (CC_SHA256_Init(&ctx) != 1) return 0;
#else
    if (SHA256_Init(&ctx) != 1) return 0;
#endif
    memset(state, 0, state_len);
    memcpy(state, &ctx, sizeof(ctx));
    return 1;
}

int sanguine_sha256_update(unsigned char *state, size_t state_len,
                           const unsigned char *data, size_t length) {
    if (state_len < sizeof(sanguine_sha256_ctx_t)) return 0;
    if (length == 0) return 1;
    sanguine_sha256_ctx_t ctx;
    memcpy(&ctx, state, sizeof(ctx));
    size_t offset = 0;
    while (offset < length) {
        size_t step = length - offset;
        if (step > 0x40000000U) step = 0x40000000U;
#ifdef __APPLE__
        if (CC_SHA256_Update(&ctx, data + offset, (CC_LONG)step) != 1) return 0;
#else
        if (SHA256_Update(&ctx, data + offset, step) != 1) return 0;
#endif
        offset += step;
    }
    memcpy(state, &ctx, sizeof(ctx));
    return 1;
}

int sanguine_sha256_final(unsigned char *state, size_t state_len,
                          unsigned char *out, size_t capacity) {
    if (state_len < sizeof(sanguine_sha256_ctx_t) || capacity != 32) return 0;
    sanguine_sha256_ctx_t ctx;
    memcpy(&ctx, state, sizeof(ctx));
#ifdef __APPLE__
    int ok = CC_SHA256_Final(out, &ctx) == 1;
#else
    int ok = SHA256_Final(out, &ctx) == 1;
#endif
    sanguine_zeroize(&ctx, sizeof(ctx));
    sanguine_zeroize(state, state_len);
    return ok;
}
