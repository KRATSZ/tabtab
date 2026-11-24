#include "ProcessProbe.h"

#include <libproc.h>
#include <limits.h>
#include <string.h>
#include <stdlib.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <unistd.h>

int pt_process(pid_t pid, PTProcess *result) {
    struct proc_bsdinfo info = {0};
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)
        || info.pbi_uid != geteuid()) return 0;
    *result = (PTProcess){pid, (pid_t)info.pbi_ppid, info.pbi_pgid, info.e_tdev, info.e_tpgid};
    return 1;
}

size_t pt_processes(PTProcess **result) {
    *result = NULL;
    int bytes = proc_listpids(PROC_UID_ONLY, geteuid(), NULL, 0);
    if (bytes <= 0) return 0;
    bytes += 128 * sizeof(pid_t);
    pid_t *pids = malloc((size_t)bytes);
    if (!pids) return 0;
    int filled = proc_listpids(PROC_UID_ONLY, geteuid(), pids, bytes);
    if (filled <= 0 || filled >= bytes) {
        free(pids);
        return 0;
    }
    size_t count = (size_t)filled / sizeof(pid_t);
    PTProcess *rows = calloc(count, sizeof(PTProcess));
    if (!rows) {
        free(pids);
        return 0;
    }
    size_t used = 0;
    for (size_t i = 0; i < count; i++) {
        if (pids[i] > 0 && pt_process(pids[i], &rows[used])) used++;
    }
    free(pids);
    *result = rows;
    return used;
}

int pt_cwd(pid_t pid, char *buffer, size_t size) {
    struct proc_vnodepathinfo info = {0};
    if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &info, sizeof(info)) != sizeof(info)) return 0;
    size_t length = strnlen(info.pvi_cdir.vip_path, sizeof(info.pvi_cdir.vip_path));
    if (!length || length == sizeof(info.pvi_cdir.vip_path) || length >= size) return 0;
    memcpy(buffer, info.pvi_cdir.vip_path, length + 1);
    return 1;
}

static const char *basename_of(const char *path) {
    const char *slash = strrchr(path, '/');
    return slash ? slash + 1 : path;
}

static const char *script_agent(const char *arg, const char *executable) {
    const char *name = basename_of(arg);
    if (strncmp(basename_of(executable), "python", 6) == 0 && strcmp(name, "aider") == 0) return "aider";
    if (strcmp(basename_of(executable), "node") != 0 && strcmp(basename_of(executable), "bun") != 0) return NULL;
    char resolved[PATH_MAX];
    const char *path = realpath(arg, resolved) ? resolved : arg;
    const char *script = basename_of(path);
    if (strstr(path, "/node_modules/@openai/codex/") && strcmp(script, "codex.js") == 0) return "codex";
    if (strstr(path, "/node_modules/@anthropic-ai/claude-code/") && strcmp(script, "cli.js") == 0) return "claude";
    if (strstr(path, "/node_modules/opencode-ai/") && strcmp(script, "opencode") == 0) return "opencode";
    return NULL;
}

static int arguments_agent(pid_t pid, const char *executable, char *output, size_t size) {
    int maxarg = 0;
    size_t length = sizeof(maxarg);
    int query[] = {CTL_KERN, KERN_ARGMAX};
    if (sysctl(query, 2, &maxarg, &length, NULL, 0) != 0 || maxarg <= 0) return 0;
    char *args = calloc(1, (size_t)maxarg + 1);
    if (!args) return 0;
    int command[] = {CTL_KERN, KERN_PROCARGS2, pid};
    length = (size_t)maxarg;
    int found = 0;
    if (sysctl(command, 3, args, &length, NULL, 0) == 0 && length > sizeof(int)) {
        int argc;
        memcpy(&argc, args, sizeof(argc));
        const char *end = args + length;
        const char *start = args + sizeof(argc);
        const char *arg0 = start + strnlen(start, (size_t)(end - start));
        while (arg0 < end && *arg0 == '\0') arg0++;
        if (argc >= 1 && arg0 < end) {
            size_t arg0_length = strnlen(arg0, (size_t)(end - arg0));
            if (arg0 + arg0_length < end) {
                const char *name = basename_of(arg0);
                char path[PATH_MAX];
                const char *agent = NULL;
                if (arg0[0] == '/' && strcmp(name, "claude") == 0 &&
                    strstr(executable, "/.local/share/claude/versions/") &&
                    realpath(arg0, path) && strcmp(path, executable) == 0)
                    agent = name;
                const char *arg1 = arg0 + arg0_length + 1;
                if (!agent && argc >= 2 && arg1 < end) {
                    size_t arg1_length = strnlen(arg1, (size_t)(end - arg1));
                    if (arg1 + arg1_length < end) {
                        if (arg1[0] == '/') agent = script_agent(arg1, executable);
                        const char *arg2 = arg1 + arg1_length + 1;
                        if (argc >= 3 && arg2 < end && strnlen(arg2, (size_t)(end - arg2)) < (size_t)(end - arg2) &&
                            strncmp(basename_of(executable), "python", 6) == 0 &&
                            strcmp(arg1, "-m") == 0 && strcmp(arg2, "aider") == 0) agent = "aider";
                    }
                }
                if (agent) found = strlcpy(output, agent, size) < size;
            }
        }
    }
    free(args);
    return found;
}

int pt_command(pid_t pid, char *buffer, size_t size) {
    char executable[PROC_PIDPATHINFO_MAXSIZE] = {0};
    if (proc_pidpath(pid, executable, sizeof(executable)) <= 0) return 0;
    const char *name = basename_of(executable);
    if ((strcmp(name, "node") == 0 || strcmp(name, "bun") == 0 || strncmp(name, "python", 6) == 0 ||
         strstr(executable, "/.local/share/claude/versions/")) &&
        arguments_agent(pid, executable, buffer, size)) return 1;
    return strlcpy(buffer, name, size) < size;
}

uint32_t pt_tty_device(const char *path) {
    struct stat info;
    if (strncmp(path, "/dev/ttys", 9) != 0 || stat(path, &info) != 0 || !S_ISCHR(info.st_mode)) return 0;
    return (uint32_t)info.st_rdev;
}
