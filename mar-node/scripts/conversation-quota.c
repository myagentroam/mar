// Linux systemd Accept=yes helper. One bounded request on stdin, one reply on stdout.
// Only the operator supplies the dedicated XFS mount. Never accept a path or project ID.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/dqblk_xfs.h>
#include <linux/fs.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/quota.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <sys/xattr.h>
#include <unistd.h>

static int quota(int root, unsigned cmd, uint32_t id, void *arg) {
    return syscall(SYS_quotactl_fd, root, QCMD(cmd, XQM_PRJQUOTA), id, arg);
}

static int directory(int parent, const char *path) {
    struct open_how how = {
        .flags = O_DIRECTORY | O_RDONLY,
        .resolve = RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH | RESOLVE_NO_XDEV
    };
    return syscall(SYS_openat2, parent, path, &how, sizeof(how));
}

static int empty(int fd) {
    DIR *dir = fdopendir(dup(fd));
    if (!dir) return 0;
    errno = 0;
    struct dirent *e;
    while ((e = readdir(dir))) {
        if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) break;
    }
    int ok = !e && !errno;
    closedir(dir);
    return ok;
}

// Persist the high-water mark before tagging. Never recycle IDs even with open deleted files.
static uint32_t allocate(int root) {
    const char *key = "trusted.mar.last-project";
    uint32_t last = 0;
    ssize_t n = fgetxattr(root, key, &last, sizeof(last));
    if (n != sizeof(last) && !(n < 0 && errno == ENODATA)) return 0;
    if (last >= INT32_MAX) return 0;
    ++last;
    // Restores can lose or roll back the counter. Never bind a second session to
    // an existing project or overwrite its limit. XFS looks up the next ID >= last.
    fs_disk_quota_t existing = {0};
    if (quota(root, Q_XGETNEXTQUOTA, last, &existing) == 0 || errno != ENOENT) return 0;
    if (fsetxattr(root, key, &last, sizeof(last), 0) || fsync(root)) return 0;
    return last;
}

static const char *apply(int root, const char *request) {
    struct statfs fs;
    struct stat st;
    struct fs_quota_statv state = {.qs_version = FS_QSTATV_VERSION1};
    unsigned required = FS_QUOTA_PDQ_ACCT | FS_QUOTA_PDQ_ENFD;
    uint64_t device, inode, bytes;
    int offset = 0;
    if (sscanf(request, "%" SCNu64 " %" SCNu64 "%n", &device, &inode, &offset) != 2 ||
        fstat(root, &st) || st.st_dev != device || st.st_ino != inode ||
        fstatfs(root, &fs) || fs.f_type != XFS_SUPER_MAGIC ||
        quota(root, Q_XGETQSTATV, 0, &state) || (state.qs_flags & required) != required)
        return "ERROR";
    if (!strcmp(request + offset, "\n")) return "OK";
    char user[44], conversation[44], path[144], end;
    if (sscanf(request + offset, " user_%43[a-zA-Z0-9_-] conversation_%43[a-zA-Z0-9_-] %" SCNu64 "%c",
               user, conversation, &bytes, &end) != 4 || end != '\n' ||
        strlen(user) != 43 || strlen(conversation) != 43 || bytes > 9007199254740991ULL)
        return "ERROR";
    if (bytes < (uint64_t)fs.f_bsize) return "FULL";
    snprintf(path, sizeof(path), "users/user_%s/sessions/conversation_%s", user, conversation);
    if (flock(root, LOCK_EX)) return "ERROR";
    int session = directory(root, path);
    if (session < 0) return "ERROR";
    // Keep the manifest and transaction metadata writable even when data + HOME are full.
    int roots[] = {directory(session, "data"), directory(session, "home")};
    struct fsxattr attr[2];
    for (int i = 0; i < 2; i++) {
        if (ioctl(roots[i], FS_IOC_FSGETXATTR, &attr[i])) return "ERROR";
        if (!attr[i].fsx_projid && !empty(roots[i])) return "ERROR";
        if (attr[i].fsx_projid && !(attr[i].fsx_xflags & FS_XFLAG_PROJINHERIT)) return "ERROR";
    }
    if (attr[0].fsx_projid != attr[1].fsx_projid) return "ERROR";
    uint32_t id = attr[0].fsx_projid;
    if (!id) {
        id = allocate(root);
        if (!id) return "ERROR";
        for (int i = 0; i < 2; i++) {
            attr[i].fsx_projid = id;
            attr[i].fsx_xflags |= FS_XFLAG_PROJINHERIT;
            if (ioctl(roots[i], FS_IOC_FSSETXATTR, &attr[i])) return "ERROR";
        }
    }
    fs_disk_quota_t current = {0};
    if (quota(root, Q_XGETQUOTA, id, &current)) return "ERROR";
    // XFS reports 512-byte basic blocks; zero would disable enforcement.
    uint64_t limit = bytes / 512;
    if (current.d_bcount > limit) return "FULL";
    if (current.d_blk_hardlimit != limit) {
        fs_disk_quota_t next = {.d_version = FS_DQUOT_VERSION, .d_flags = FS_PROJ_QUOTA,
                                .d_id = id, .d_fieldmask = FS_DQ_BHARD, .d_blk_hardlimit = limit};
        if (quota(root, Q_XSETQLIM, id, &next)) return "ERROR";
    }
    return "OK";
}

int main(int argc, char **argv) {
    char request[256];
    if (argc != 2 || !fgets(request, sizeof(request), stdin)) return 1;
    int root = open(argv[1], O_DIRECTORY | O_NOFOLLOW | O_RDONLY);
    puts(root < 0 ? "ERROR" : apply(root, request));
    return 0;
}
