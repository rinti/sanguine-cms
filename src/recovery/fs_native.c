#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <sys/stat.h>
#include <unistd.h>

// Set POSIX mode bits on a regular file or directory without following a trailing symlink.
int sanguine_chmod_nofollow(const char *path, uint32_t mode) {
    if (!path || !*path) return -1;
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return -1;
    int rc = fchmod(fd, (mode_t)(mode & 0777U));
    int saved = errno;
    close(fd);
    errno = saved;
    return rc == 0 ? 0 : -1;
}
