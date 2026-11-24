#ifndef PROMPT_TAB_PROCESS_PROBE_H
#define PROMPT_TAB_PROCESS_PROBE_H

#include <stdint.h>
#include <stddef.h>
#include <sys/types.h>

typedef struct {
    pid_t pid;
    pid_t parent;
    uint32_t group;
    uint32_t tty;
    uint32_t foreground;
} PTProcess;

size_t pt_processes(PTProcess **result);
int pt_process(pid_t pid, PTProcess *result);
int pt_cwd(pid_t pid, char *buffer, size_t size);
int pt_command(pid_t pid, char *buffer, size_t size);
uint32_t pt_tty_device(const char *path);

#endif
