#include <sqlite3.h>
#include <stdint.h>
#include <string.h>

// The out parameter is only initialized on success. Never retain Blood buffers.
int sanguine_open(const char *path, int flags, int timeout_ms, uintptr_t *out) {
    sqlite3 *db = NULL;
    int read_only = (flags & SQLITE_OPEN_READONLY) != 0 && (flags & SQLITE_OPEN_READWRITE) == 0;
    int open_flags = read_only ? ((flags & ~SQLITE_OPEN_READONLY) | SQLITE_OPEN_READWRITE) : flags;
    int rc = sqlite3_open_v2(path, &db, open_flags, NULL);
    if (read_only && (rc == SQLITE_CANTOPEN || rc == SQLITE_READONLY)) {
        if (db) {
            sqlite3_close_v2(db);
            db = NULL;
        }
        rc = sqlite3_open_v2(path, &db, flags, NULL);
    }
    if (rc == SQLITE_OK) rc = sqlite3_busy_timeout(db, timeout_ms);
    if (rc == SQLITE_OK) {
        int enabled = 0;
        rc = sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_FKEY, 1, &enabled);
        if (rc == SQLITE_OK && !enabled) rc = SQLITE_ERROR;
    }
    if (rc == SQLITE_OK && read_only) {
        rc = sqlite3_exec(db, "PRAGMA query_only = ON", NULL, NULL, NULL);
    }
    if (rc != SQLITE_OK) {
        sqlite3_close_v2(db);
        return rc;
    }
    *out = (uintptr_t)db;
    return SQLITE_OK;
}

int sanguine_prepare(sqlite3 *db, const char *sql, uintptr_t *out) {
    sqlite3_stmt *stmt = NULL;
    const char *tail = NULL;
    int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, &tail);
    if (rc != SQLITE_OK) return rc;
    if (!stmt || tail[strspn(tail, " \t\r\n")]) {
        sqlite3_finalize(stmt);
        return SQLITE_MISUSE;
    }
    *out = (uintptr_t)stmt;
    return SQLITE_OK;
}

int sanguine_bind_text(sqlite3_stmt *stmt, int index, const char *text, size_t len) {
    return sqlite3_bind_text64(stmt, index, len ? text : "", len, SQLITE_TRANSIENT, SQLITE_UTF8);
}

int sanguine_copy_text(sqlite3_stmt *stmt, int index, unsigned char *dst, size_t len) {
    const unsigned char *text = sqlite3_column_text(stmt, index);
    if (!text) return SQLITE_NOMEM;
    if (len != (size_t)sqlite3_column_bytes(stmt, index)) return SQLITE_MISMATCH;
    if (len) memcpy(dst, text, len);
    return SQLITE_OK;
}
