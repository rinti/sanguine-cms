// A fresh libcurl handle per request, no connection pool, proxy or redirects.
// Check the actual IPv4 socket address on every connect (including DNS retries).
#include <arpa/inet.h>
#include <curl/curl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>

#define SANGUINE_HOOK_MAX_RESPONSE_BYTES 65536U

static int allowed(struct in_addr ip, int local) {
    uint32_t n = ntohl(ip.s_addr);
    if (local) return n == INADDR_LOOPBACK;
    // Unspecified, private, shared, loopback, link-local, special use,
    // documentation, benchmarking, multicast and reserved address space.
    return n >> 24 != 0 && n >> 24 != 10 && n >> 22 != 0x191 &&
           n >> 24 != 127 && n >> 16 != 0xa9fe && n >> 20 != 0xac1 &&
           n >> 8 != 0xc00000 && n >> 8 != 0xc00002 && n >> 8 != 0xc05863 &&
           n >> 16 != 0xc0a8 && n >> 17 != 0x6309 && n >> 8 != 0xc63364 &&
           n >> 8 != 0xcb0071 && n >> 24 < 224;
}

static curl_socket_t open_checked(void *ctx, curlsocktype purpose, struct curl_sockaddr *addr) {
    if (purpose != CURLSOCKTYPE_IPCXN || addr->family != AF_INET ||
        addr->socktype != SOCK_STREAM ||
        addr->addrlen != sizeof(struct sockaddr_in)) return CURL_SOCKET_BAD;
    const struct sockaddr_in *dest = (const struct sockaddr_in *)&addr->addr;
    if (!allowed(dest->sin_addr, *(int *)ctx)) return CURL_SOCKET_BAD;
    return socket(addr->family, addr->socktype, addr->protocol);
}

static int valid_port_str(const char *port) {
    if (!port || !*port) return 0;
    unsigned long value = 0;
    for (const char *p = port; *p; ++p) {
        if (*p < '0' || *p > '9') return 0;
        value = value * 10 + (unsigned long)(*p - '0');
        if (value > 65535UL) return 0;
    }
    return value >= 1UL && value <= 65535UL;
}

static int valid_remote_hostname(const char *host) {
    size_t len = strlen(host);
    if (len == 0 || len > 253) return 0;
    if (strchr(host, ':')) return 0;
    if (host[0] == '.' || host[len - 1] == '.') return 0;
    if (strstr(host, "..")) return 0;
    if (strcasecmp(host, "localhost") == 0) return 0;
    struct in_addr ip;
    if (inet_aton(host, &ip)) return allowed(ip, 0);
    return strchr(host, '.') != NULL;
}

static int valid_signature_hex(const char *sig) {
    if (!sig) return 0;
    for (size_t i = 0; i < 64; ++i) {
        unsigned char c = (unsigned char)sig[i];
        int ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
        if (!ok) return 0;
    }
    return sig[64] == '\0';
}

int sanguine_hook_valid(const char *url, int local) {
    if (!url || strlen(url) > 2048 || strpbrk(url, "#\\?") ||
        (local ? strncmp(url, "http://127.0.0.1:", 17) : strncmp(url, "https://", 8))) return 0;
    for (const unsigned char *p = (const unsigned char *)url; *p; ++p)
        if (*p <= 32 || *p >= 127) return 0;
    CURLU *u = curl_url();
    char *host = NULL;
    char *port = NULL;
    int valid = 0;
    if (u && !curl_url_set(u, CURLUPART_URL, url, CURLU_DISALLOW_USER) &&
        !curl_url_get(u, CURLUPART_HOST, &host, 0)) {
        if (local) {
            if (!curl_url_get(u, CURLUPART_PORT, &port, 0) &&
                valid_port_str(port) && strcmp(host, "127.0.0.1") == 0) {
                valid = 1;
            }
        } else {
            valid = valid_remote_hostname(host);
        }
    }
    curl_free(port);
    curl_free(host);
    curl_url_cleanup(u);
    return valid;
}

static size_t discard(char *data, size_t size, size_t count, void *ctx) {
    (void)data;
    size_t *received = (size_t *)ctx;
    if (count != 0 && size > SIZE_MAX / count) return 0;
    size_t bytes = size * count;
    if (bytes > SANGUINE_HOOK_MAX_RESPONSE_BYTES ||
        *received > SANGUINE_HOOK_MAX_RESPONSE_BYTES - bytes) {
        return 0;
    }
    *received += bytes;
    return bytes;
}

int sanguine_hook_post(const char *url, int local, const char *signature,
                       const unsigned char *body, size_t length) {
    if (!url || !signature || (length > 0 && !body)) return -1;
    if (!valid_signature_hex(signature)) return -2;
    if (!sanguine_hook_valid(url, local)) return -1;
    CURL *curl = curl_easy_init();
    if (!curl) return 0;
    long status = 0;
    size_t received = 0;
    char header[128];
    snprintf(header, sizeof header, "X-Sanguine-Signature: sha256=%s", signature);
    struct curl_slist *headers = curl_slist_append(NULL, "Content-Type: application/json");
    if (!headers) goto done;
    struct curl_slist *signed_headers = curl_slist_append(headers, header);
    if (!signed_headers) goto done;
    headers = signed_headers;
#define SET(option, value) if (curl_easy_setopt(curl, option, value) != CURLE_OK) goto done
    SET(CURLOPT_URL, url);
    SET(CURLOPT_POST, 1L);
    SET(CURLOPT_PROTOCOLS_STR, local ? "http" : "https");
    SET(CURLOPT_PROXY, "");
    SET(CURLOPT_IPRESOLVE, CURL_IPRESOLVE_V4);
    SET(CURLOPT_OPENSOCKETFUNCTION, open_checked);
    SET(CURLOPT_OPENSOCKETDATA, &local);
    SET(CURLOPT_FOLLOWLOCATION, 0L);
    if (!local) {
        SET(CURLOPT_SSL_VERIFYPEER, 1L);
        SET(CURLOPT_SSL_VERIFYHOST, 2L);
        SET(CURLOPT_SSLVERSION, (long)CURL_SSLVERSION_TLSv1_2);
    }
    SET(CURLOPT_NOSIGNAL, 1L);
    SET(CURLOPT_CONNECTTIMEOUT_MS, 2000L);
    SET(CURLOPT_TIMEOUT_MS, 5000L);
    SET(CURLOPT_HTTPHEADER, headers);
    SET(CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)length);
    SET(CURLOPT_POSTFIELDS, body ? (const void *)body : (const void *)"");
    SET(CURLOPT_WRITEFUNCTION, discard);
    SET(CURLOPT_WRITEDATA, &received);
#undef SET
    if (!(curl_version_info(CURLVERSION_NOW)->features & CURL_VERSION_ASYNCHDNS)) goto done;
    if (curl_easy_perform(curl) == CURLE_OK)
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
done:
    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);
    return (int)status;
}
